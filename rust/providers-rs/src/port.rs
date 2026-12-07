//! The Rust port of `apps/desktop/src/providers.ts`.

#![forbid(unsafe_code)]

use serde_json::{Map, Value};

const PROVIDERS: &[(&str, &str, bool, Option<&str>)] = &[
    ("anthropic", "Anthropic", true, Some("anthropic_api_key")),
    ("openrouter", "OpenRouter", true, Some("openrouter_api_key")),
    ("openai", "OpenAI", true, Some("openai_api_key")),
    ("google", "Google", true, Some("google_api_key")),
    ("ollama", "Ollama (local)", false, None),
];

/// Port of `providerOption` (`apps/desktop/src/providers.ts:33`).
pub fn provider_option(id: String) -> Result<Option<Value>, String> {
    for &(pid, name, requires_api_key, secret_key) in PROVIDERS {
        if pid == id {
            let mut m = Map::with_capacity(4);
            m.insert("id".to_owned(), Value::String(pid.to_owned()));
            m.insert("name".to_owned(), Value::String(name.to_owned()));
            m.insert("requiresApiKey".to_owned(), Value::Bool(requires_api_key));
            m.insert(
                "secretKey".to_owned(),
                secret_key
                    .map(|s| Value::String(s.to_owned()))
                    .unwrap_or(Value::Null),
            );
            return Ok(Some(Value::Object(m)));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finds_known_and_unknown_providers() {
        assert_eq!(
            provider_option("anthropic".into()).unwrap(),
            Some(
                json!({"id": "anthropic", "name": "Anthropic", "requiresApiKey": true, "secretKey": "anthropic_api_key"})
            )
        );
        assert_eq!(
            provider_option("ollama".into()).unwrap(),
            Some(
                json!({"id": "ollama", "name": "Ollama (local)", "requiresApiKey": false, "secretKey": null})
            )
        );
        assert_eq!(provider_option("missing".into()).unwrap(), None);
    }
}
