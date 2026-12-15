//! OAuth for public native clients with a Client ID Metadata Document.
//! Tokens never enter the serializable MCP server configuration.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::{
    digest::{SHA256, digest},
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{io::AsyncReadExt, net::TcpListener, time::timeout};
use url::Url;

pub type ReadSecret = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
pub type WriteSecret =
    Arc<dyn Fn(&str, Option<&str>) -> std::result::Result<(), String> + Send + Sync>;
#[derive(Clone)]
pub struct Vault {
    pub read: ReadSecret,
    pub write: WriteSecret,
}

const CALLBACK: &str = "http://127.0.0.1:43117/callback";

fn invalid(msg: &str) -> McpError {
    McpError::Protocol(msg.into())
}
fn epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn random() -> Result<String> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| invalid("Randomness unavailable"))?;
    Ok(B64.encode(bytes))
}
fn endpoint(s: &str) -> Result<Url> {
    let u = Url::parse(s).map_err(|_| invalid("Invalid OAuth URL"))?;
    if u.scheme() != "https"
        || u.fragment().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
    {
        return Err(invalid(
            "OAuth requires HTTPS URLs without credentials or fragments",
        ));
    }
    Ok(u)
}
fn well_known(url: &Url, kind: &str) -> Url {
    let mut u = url.clone();
    u.set_query(None);
    u.set_path(&format!(
        "/.well-known/{kind}{}",
        url.path().trim_end_matches('/')
    ));
    u
}

#[derive(Serialize, Deserialize)]
struct Grant {
    issuer: String,
    endpoint: String,
    access: String,
    refresh: Option<String>,
    expires: Option<u64>,
}

#[derive(Clone)]
pub struct Authorization {
    vault: Vault,
    key: String,
    resource: Url,
    client_id: String,
}

impl Authorization {
    pub fn new(vault: Vault, name: &str, cfg: &McpHttpConfig) -> Result<Self> {
        let resource = endpoint(&cfg.url)?;
        let client_id = cfg
            .client_metadata_url
            .as_deref()
            .ok_or_else(|| invalid("Set the HTTPS client metadata URL for OAuth"))?;
        let client = endpoint(client_id)?;
        if client.path() == "/" || client.query().is_some() {
            return Err(invalid("Invalid client metadata path"));
        }
        let binding = json!([name, resource.as_str(), client_id]).to_string();
        let key = format!(
            "mcp.oauth.{}",
            B64.encode(digest(&SHA256, binding.as_bytes()))
        );
        Ok(Self {
            vault,
            key,
            resource,
            client_id: client_id.into(),
        })
    }
    pub fn clear(&self) -> Result<()> {
        (self.vault.write)(&self.key, None).map_err(|_| invalid("Keychain deletion failed"))
    }
    async fn exchange(
        &self,
        http: &Client,
        issuer: &str,
        token_url: &str,
        extra: &[(&str, &str)],
        old: Option<String>,
    ) -> Result<Grant> {
        let mut form = vec![
            ("client_id", self.client_id.as_str()),
            ("resource", self.resource.as_str()),
        ];
        form.extend_from_slice(extra);
        let response = http
            .post(endpoint(token_url)?)
            .form(&form)
            .send()
            .await
            .map_err(|_| invalid("OAuth token request failed"))?;
        if !response.status().is_success() {
            return Err(McpError::AuthRequired);
        }
        let body: Value = response
            .json()
            .await
            .map_err(|_| invalid("Invalid token response"))?;
        if !body["token_type"]
            .as_str()
            .is_some_and(|v| v.eq_ignore_ascii_case("bearer"))
        {
            return Err(invalid("Expected bearer token"));
        }
        let grant = Grant {
            issuer: issuer.into(),
            endpoint: token_url.into(),
            access: body["access_token"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid("Missing access token"))?
                .into(),
            refresh: body["refresh_token"].as_str().map(str::to_string).or(old),
            expires: body["expires_in"]
                .as_u64()
                .map(|n| epoch().saturating_add(n)),
        };
        Ok(grant)
    }
    fn save(&self, grant: &Grant) -> Result<()> {
        (self.vault.write)(&self.key, Some(&serde_json::to_string(grant)?))
            .map_err(|_| invalid("Keychain write failed"))
    }
    pub(super) async fn access(&self, http: &Client) -> Result<String> {
        let raw = (self.vault.read)(&self.key).ok_or(McpError::AuthRequired)?;
        let grant: Grant = serde_json::from_str(&raw).map_err(|_| McpError::AuthRequired)?;
        if grant.expires.is_none_or(|v| v > epoch() + 30) {
            return Ok(grant.access);
        }
        let refresh = grant.refresh.ok_or(McpError::AuthRequired)?;
        let updated = self
            .exchange(
                http,
                &grant.issuer,
                &grant.endpoint,
                &[("grant_type", "refresh_token"), ("refresh_token", &refresh)],
                Some(refresh.clone()),
            )
            .await?;
        self.save(&updated)?;
        Ok(updated.access)
    }

    pub async fn login(&self, show: impl FnOnce(String)) -> Result<()> {
        let http = http_client()?;
        let mut resource_url = well_known(&self.resource, "oauth-protected-resource");
        let mut res = http.get(resource_url.clone()).send().await?;
        if res.status() == 404 && self.resource.path() != "/" {
            resource_url.set_path("/.well-known/oauth-protected-resource");
            res = http.get(resource_url).send().await?;
        }
        let metadata: Value = res.error_for_status()?.json().await?;
        if endpoint(metadata["resource"].as_str().unwrap_or_default())? != self.resource {
            return Err(invalid("OAuth protected resource mismatch"));
        }
        let issuer = metadata["authorization_servers"][0]
            .as_str()
            .ok_or_else(|| invalid("Missing authorization server"))?;
        let base = endpoint(issuer)?;
        if base.query().is_some() {
            return Err(invalid("Invalid issuer"));
        }
        let info: Value = http
            .get(well_known(&base, "oauth-authorization-server"))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        if info["issuer"] != issuer {
            return Err(invalid("OAuth issuer mismatch"));
        }
        let mut auth = endpoint(info["authorization_endpoint"].as_str().unwrap_or_default())?;
        let token_url = info["token_endpoint"].as_str().unwrap_or_default();
        endpoint(token_url)?;
        let verifier = random()?;
        let challenge = B64.encode(digest(&SHA256, verifier.as_bytes()));
        let state = random()?;
        auth.query_pairs_mut().extend_pairs([
            ("client_id", self.client_id.as_str()),
            ("resource", self.resource.as_str()),
            ("redirect_uri", CALLBACK),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge),
            ("state", &state),
        ]);
        let listener = TcpListener::bind(("127.0.0.1", 43117)).await?;
        show(auth.into());
        let code = timeout(Duration::from_secs(300), callback(listener, &state, issuer))
            .await
            .map_err(|_| invalid("OAuth callback timed out"))??;
        let grant = self
            .exchange(
                &http,
                issuer,
                token_url,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code),
                    ("code_verifier", &verifier),
                    ("redirect_uri", CALLBACK),
                ],
                None,
            )
            .await?;
        self.save(&grant)
    }
}

pub(super) fn http_client() -> Result<Client> {
    Ok(Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(60))
        .build()?)
}

fn parse_callback(line: &str, state: &str, issuer: &str) -> Option<String> {
    let path = line.strip_prefix("GET ")?.split_whitespace().next()?;
    if !path.starts_with("/callback?") {
        return None;
    }
    let u = Url::parse(&format!("http://127.0.0.1:43117{path}")).ok()?;
    let mut fields = BTreeMap::new();
    for (k, v) in u.query_pairs() {
        if fields.insert(k, v).is_some() {
            return None;
        }
    }
    if fields.get("state")? != state || fields.get("iss")? != issuer || fields.contains_key("error")
    {
        return None;
    }
    fields
        .remove("code")
        .filter(|v| !v.is_empty())
        .map(|s| s.into_owned())
}

async fn callback(listener: TcpListener, state: &str, issuer: &str) -> Result<String> {
    loop {
        let (stream, _) = listener.accept().await?;
        let mut reader = BufReader::new(stream.take(8192));
        let mut line = String::new();
        if !matches!(
            timeout(Duration::from_secs(3), reader.read_line(&mut line)).await,
            Ok(Ok(_))
        ) {
            continue;
        }
        let code = parse_callback(&line, state, issuer);
        let response = if code.is_some() {
            "200 OK"
        } else {
            "400 Bad Request"
        };
        let _=reader.get_mut().get_mut().write_all(format!("HTTP/1.1 {response}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nReturn to jd-harness.").as_bytes()).await;
        if let Some(code) = code {
            return Ok(code);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn callback_binds_state_and_issuer() {
        let line = "GET /callback?state=s&code=c&iss=https%3A%2F%2Fissuer.example";
        assert_eq!(
            parse_callback(line, "s", "https://issuer.example").as_deref(),
            Some("c")
        );
        assert!(parse_callback(line, "x", "https://issuer.example").is_none());
        assert!(parse_callback(line, "s", "https://other.example").is_none());
        assert!(
            parse_callback(&format!("{line}&state=s"), "s", "https://issuer.example").is_none()
        );
    }

    #[tokio::test]
    async fn credentials_are_bound_to_server_resource_and_client() {
        let store = Arc::new(std::sync::Mutex::new(BTreeMap::<String, String>::new()));
        let reader = store.clone();
        let vault = Vault {
            read: Arc::new(move |k| reader.lock().unwrap().get(k).cloned()),
            write: Arc::new(move |k, v| {
                let mut values = store.lock().unwrap();
                match v {
                    Some(value) => {
                        values.insert(k.into(), value.into());
                    }
                    None => {
                        values.remove(k);
                    }
                }
                Ok(())
            }),
        };
        let mut cfg:McpHttpConfig=serde_json::from_value(json!({"url":"https://example.com/mcp","auth":"oauth","clientMetadataUrl":"https://client.example/id.json"})).unwrap();
        let auth = Authorization::new(vault.clone(), "first", &cfg).unwrap();
        let http = http_client().unwrap();
        let grant = Grant {
            issuer: "https://issuer.example".into(),
            endpoint: "https://issuer.example/token".into(),
            access: random().unwrap(),
            refresh: None,
            expires: None,
        };
        auth.save(&grant).unwrap();
        assert_eq!(auth.access(&http).await.unwrap(), grant.access);
        assert!(
            Authorization::new(vault.clone(), "second", &cfg)
                .unwrap()
                .access(&http)
                .await
                .is_err()
        );
        cfg.url.push_str("/other");
        assert!(
            Authorization::new(vault.clone(), "first", &cfg)
                .unwrap()
                .access(&http)
                .await
                .is_err()
        );
        cfg.url = "https://example.com/mcp".into();
        cfg.client_metadata_url = Some("https://client.example/other.json".into());
        assert!(
            Authorization::new(vault, "first", &cfg)
                .unwrap()
                .access(&http)
                .await
                .is_err()
        );
        auth.clear().unwrap();
        assert!(matches!(
            auth.access(&http).await,
            Err(McpError::AuthRequired)
        ));
    }
}
