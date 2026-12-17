//! Validate each hop and pin the connection to the addresses we checked.
use jd_contracts::ToolResult;
use reqwest::{Client, header, redirect};
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use url::{Host, Url};

const MAX_BYTES: usize = 2_000_000;
const MAX_REDIRECTS: usize = 5;

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_documentation()
                && a != 0
                && a < 224
                && !(a == 100 && (64..=127).contains(&b))
                && !matches!((a, b, c), (198, 18..=19, _) | (192, 0, 0) | (192, 88, 99))
        }
        IpAddr::V6(v) => {
            // Only global unicast. Exclude transition, special and documentation ranges.
            let [a, b, ..] = v.segments();
            (0x2000..=0x3fff).contains(&a)
                && !(a == 0x2001 && (b <= 0x1ff || b == 0xdb8))
                && a != 0x2002
                && !(a == 0x3fff && b <= 0xfff)
        }
    }
}

fn validate(addrs: &[SocketAddr]) -> Result<(), String> {
    if addrs.is_empty() || addrs.iter().any(|a| !public(a.ip())) {
        return Err("refusing a non-public or unresolved address".into());
    }
    Ok(())
}

async fn client_for(url: &Url) -> Result<Client, String> {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("expected an HTTP(S) URL without credentials".into());
    }
    let port = url.port_or_known_default().ok_or("missing port")?;
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(redirect::Policy::none());
    match url.host().ok_or("missing host")? {
        Host::Domain(name) => {
            if name.trim_end_matches('.').is_empty() {
                return Err("missing host".into());
            }
            let addresses: Vec<_> = tokio::net::lookup_host((name, port))
                .await
                .map_err(|e| e.to_string())?
                .collect();
            validate(&addresses)?;
            builder = builder.resolve_to_addrs(name, &addresses);
        }
        Host::Ipv4(v) => validate(&[SocketAddr::new(v.into(), port)])?,
        Host::Ipv6(v) => validate(&[SocketAddr::new(v.into(), port)])?,
    }
    builder.build().map_err(|e| e.to_string())
}

async fn fetch(input: &str) -> Result<ToolResult, String> {
    let mut url = Url::parse(input).map_err(|_| "invalid URL")?;
    for hop in 0..=MAX_REDIRECTS {
        let mut response = client_for(&url)
            .await?
            .get(url.clone())
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;
        let status = response.status();
        if status.is_redirection()
            && let Some(location) = response.headers().get(header::LOCATION)
        {
            if hop == MAX_REDIRECTS {
                return Err("too many redirects".into());
            }
            url = url
                .join(location.to_str().map_err(|_| "invalid redirect")?)
                .map_err(|_| "invalid redirect")?;
            continue;
        }
        let mime = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !mime.starts_with("text/") && !mime.contains("json") {
            return Err("unsupported content type".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| e.without_url().to_string())?
        {
            bytes.extend_from_slice(&chunk[..chunk.len().min(MAX_BYTES - bytes.len())]);
            if bytes.len() == MAX_BYTES {
                break;
            }
        }
        let mut content: String = String::from_utf8_lossy(&bytes)
            .chars()
            .take(16_000)
            .collect();
        if !status.is_success() {
            content = format!("HTTP {status}\n{content}");
        }
        return Ok(ToolResult {
            content,
            is_error: !status.is_success(),
        });
    }
    Err("too many redirects".into())
}

pub(super) async fn execute(url: &str, timeout_ms: Option<u64>) -> ToolResult {
    let limit = Duration::from_millis(timeout_ms.filter(|n| *n > 0).unwrap_or(20_000).min(120_000));
    tokio::time::timeout(limit, fetch(url))
        .await
        .unwrap_or_else(|_| Err("timed out".into()))
        .unwrap_or_else(|e| ToolResult {
            content: format!("web_fetch failed: {e}"),
            is_error: true,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_local_and_encoded_addresses_even_on_redirect() {
        let origin = Url::parse("https://example.org/").unwrap();
        for target in [
            "file:///tmp/test",
            "//127.0.0.1",
            "http://2130706433",
            "https://10.0.0.1",
            "http://172.31.0.1",
            "http://192.168.1.1",
            "http://169.254.169.254",
            "http://100.64.0.1",
            "http://[::1]",
            "http://[::ffff:127.0.0.1]",
            "http://[fe80::1]",
            "http://[fd00::1]",
            "http://[ff02::1]",
        ] {
            let url = origin.join(target).unwrap();
            assert!(client_for(&url).await.is_err(), "{target}");
        }
    }

    #[test]
    fn rejects_mixed_dns_results() {
        let public = [
            "1.1.1.1:443".parse().unwrap(),
            "[2606:4700:4700::1111]:443".parse().unwrap(),
        ];
        assert!(validate(&public).is_ok());
        assert!(validate(&[public[0], "127.0.0.1:443".parse().unwrap()]).is_err());
        assert!(validate(&[]).is_err());
    }
}
