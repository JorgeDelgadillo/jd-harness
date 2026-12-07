//! Safe Markdown + GFM + syntax-highlighted HTML renderer using
//! `pulldown-cmark` and `syntect` (`default-fancy`, WASM-compatible).

#![forbid(unsafe_code)]

use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag, TagEnd, html};
use std::sync::LazyLock;
use syntect::highlighting::ThemeSet;
use syntect::html::highlighted_html_for_string;
use syntect::parsing::SyntaxSet;

static SYNTAX_SET: LazyLock<SyntaxSet> = LazyLock::new(SyntaxSet::load_defaults_newlines);
static THEME_SET: LazyLock<ThemeSet> = LazyLock::new(ThemeSet::load_defaults);

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Render Markdown (with GFM tables, strikethrough, tasklists) to sanitized HTML,
/// highlighting fenced code blocks with `syntect`.
pub fn render_markdown(input: &str) -> String {
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let parser = Parser::new_ext(input, options);

    let mut events: Vec<Event<'_>> = Vec::new();
    let mut in_code: Option<(String, String)> = None;

    for ev in parser {
        match ev {
            Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(lang))) => {
                in_code = Some((lang.to_string(), String::new()));
            }
            Event::Text(text) if in_code.is_some() => {
                if let Some((_, ref mut buf)) = in_code {
                    buf.push_str(&text);
                }
            }
            Event::End(TagEnd::CodeBlock) if in_code.is_some() => {
                if let Some((lang, code)) = in_code.take() {
                    let highlighted = highlight_code(&lang, &code);
                    events.push(Event::Html(highlighted.into()));
                }
            }
            // Escape raw HTML from model output (matches react-markdown default XSS safety).
            Event::Html(raw) | Event::InlineHtml(raw) => {
                events.push(Event::Text(raw));
            }
            other => events.push(other),
        }
    }

    let mut out = String::new();
    html::push_html(&mut out, events.into_iter());
    out
}

fn highlight_code(lang: &str, code: &str) -> String {
    let token = lang.trim().split_whitespace().next().unwrap_or("");
    let syntax = if token.is_empty() {
        SYNTAX_SET.find_syntax_plain_text()
    } else {
        SYNTAX_SET
            .find_syntax_by_token(token)
            .unwrap_or_else(|| SYNTAX_SET.find_syntax_plain_text())
    };
    let theme = THEME_SET
        .themes
        .get("base16-ocean.dark")
        .or_else(|| THEME_SET.themes.values().next());
    if let Some(theme) = theme
        && let Ok(html) = highlighted_html_for_string(code, &SYNTAX_SET, syntax, theme)
    {
        return html;
    }
    format!("<pre><code>{}</code></pre>", escape_html(code))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_gfm_and_escapes_raw_html() {
        let html = render_markdown(
            "Hello **Rust**\n\n<script>alert(1)</script>\n\n```rust\nfn main() {}\n```",
        );
        assert!(html.contains("<strong>Rust</strong>"));
        assert!(!html.contains("<script>"));
        assert!(html.contains("fn"));
    }
}
