//! Pure-Rust Leptos (WASM) desktop application for jd-harness.

#![forbid(unsafe_code)]

mod ipc;
mod markdown;

use jd_contracts::{BtwThread, ContentBlock, Message, Project, Role, Session};
use leptos::prelude::*;
use serde_json::json;
use wasm_bindgen_futures::spawn_local;

#[derive(Clone, Copy, PartialEq, Eq)]
enum RightTab {
    Files,
    Changes,
    Mcp,
    Usage,
}

#[component]
fn App() -> impl IntoView {
    let (projects, set_projects) = signal(Vec::<Project>::new());
    let (sessions, set_sessions) = signal(Vec::<Session>::new());
    let (active_session_id, set_active_session_id) = signal(Option::<String>::None);
    let (messages, set_messages) = signal(Vec::<Message>::new());
    let (btw_threads, set_btw_threads) = signal(Vec::<BtwThread>::new());
    let (composer, set_composer) = signal(String::new());
    let (right_tab, set_right_tab) = signal(RightTab::Files);
    let (status_text, set_status_text) = signal("Ready (Rust core)".to_owned());

    // Initial load from Tauri / jd-core
    Effect::new(move |_| {
        spawn_local(async move {
            if let Ok(res) = ipc::core_call("project.list", json!({})).await
                && let Ok(list) = serde_json::from_value::<Vec<Project>>(res["projects"].clone())
            {
                set_projects.set(list);
            }
            if let Ok(res) = ipc::core_call("session.list", json!({})).await
                && let Ok(list) = serde_json::from_value::<Vec<Session>>(res["sessions"].clone())
            {
                if let Some(first) = list.first() {
                    set_active_session_id.set(Some(first.id.clone()));
                }
                set_sessions.set(list);
            }
        });
    });

    let open_session = move |sid: String| {
        set_active_session_id.set(Some(sid.clone()));
        spawn_local(async move {
            if let Ok(res) = ipc::core_call("session.open", json!({ "sessionId": sid })).await
                && let Ok(msgs) = serde_json::from_value::<Vec<Message>>(res["messages"].clone())
            {
                set_messages.set(msgs);
            }
            if let Ok(res) = ipc::core_call("btw.list", json!({ "sessionId": sid })).await
                && let Ok(threads) =
                    serde_json::from_value::<Vec<BtwThread>>(res["threads"].clone())
            {
                set_btw_threads.set(threads);
            }
        });
    };

    let create_session = move |_| {
        spawn_local(async move {
            if let Ok(res) =
                ipc::core_call("session.create", json!({ "title": "New session" })).await
                && let Ok(sess) = serde_json::from_value::<Session>(res)
            {
                let sid = sess.id.clone();
                set_sessions.update(|list| list.insert(0, sess));
                set_active_session_id.set(Some(sid));
                set_messages.set(Vec::new());
            }
        });
    };

    let send_message = move |_| {
        let text = composer.get().trim().to_owned();
        if text.is_empty() {
            return;
        }
        let Some(sid) = active_session_id.get() else {
            return;
        };
        set_composer.set(String::new());
        set_status_text.set("Streaming…".to_owned());
        spawn_local(async move {
            let _ =
                ipc::core_call("message.send", json!({ "sessionId": sid, "content": text })).await;
            if let Ok(res) = ipc::core_call("session.open", json!({ "sessionId": sid })).await
                && let Ok(msgs) = serde_json::from_value::<Vec<Message>>(res["messages"].clone())
            {
                set_messages.set(msgs);
            }
            set_status_text.set("Ready (Rust core)".to_owned());
        });
    };

    view! {
        <div class="app-shell">
            <aside class="sidebar">
                <div class="sidebar-header">
                    <strong>"jd-harness (Rust)"</strong>
                    <button on:click=create_session>"+ New"</button>
                </div>
                <div class="project-count">
                    {move || format!("{} projects · {} sessions", projects.get().len(), sessions.get().len())}
                </div>
                <ul class="session-list">
                    <For
                        each=move || sessions.get()
                        key=|s| s.id.clone()
                        children=move |sess| {
                            let sid = sess.id.clone();
                            let sid_class = sid.clone();
                            let title = if sess.title.is_empty() {
                                "Untitled".to_owned()
                            } else {
                                sess.title.clone()
                            };
                            view! {
                                <li
                                    class=move || if active_session_id.get().as_deref() == Some(sid_class.as_str()) { "session-item active" } else { "session-item" }
                                    on:click=move |_| open_session(sid.clone())
                                >
                                    {title}
                                </li>
                            }
                        }
                    />
                </ul>
            </aside>

            <main class="chat-pane">
                <div class="messages">
                    <For
                        each=move || messages.get()
                        key=|m| m.id.clone()
                        children=move |msg| {
                            let role_class = if msg.role == Role::User { "msg user" } else { "msg assistant" };
                            let text: String = msg
                                .content
                                .iter()
                                .filter_map(|b| match b {
                                    ContentBlock::Text { text } => Some(text.as_str()),
                                    _ => None,
                                })
                                .collect::<Vec<_>>()
                                .join("\n\n");
                            let html = markdown::render_markdown(&text);
                            view! {
                                <article class=role_class>
                                    <div class="msg-body" inner_html=html></div>
                                </article>
                            }
                        }
                    />
                </div>

                <div class="composer">
                    <textarea
                        prop:value=composer
                        on:input=move |ev| set_composer.set(event_target_value(&ev))
                        placeholder="Message jd-harness or /btw:ask …"
                    />
                    <button on:click=send_message>"Send"</button>
                </div>

                <footer class="status-bar">
                    <span>{move || status_text.get()}</span>
                    <span>{move || format!("BTW threads: {}", btw_threads.get().len())}</span>
                </footer>
            </main>

            <aside class="right-pane">
                <div class="right-tabs">
                    <button on:click=move |_| set_right_tab.set(RightTab::Files)>"Files"</button>
                    <button on:click=move |_| set_right_tab.set(RightTab::Changes)>"Changes"</button>
                    <button on:click=move |_| set_right_tab.set(RightTab::Mcp)>"MCP"</button>
                    <button on:click=move |_| set_right_tab.set(RightTab::Usage)>"Usage"</button>
                </div>
                <div class="right-content">
                    {move || match right_tab.get() {
                        RightTab::Files => "Workspace files browser (backed by jd-core files.list/files.read)",
                        RightTab::Changes => "Git changes & diffs (backed by jd-core git.status/git.diff)",
                        RightTab::Mcp => "MCP servers & selective tools (backed by jd-mcp)",
                        RightTab::Usage => "Session usage & metrics (backed by jd-storage)",
                    }}
                </div>
            </aside>
        </div>
    }
}

fn main() {
    leptos::mount::mount_to_body(App);
}
