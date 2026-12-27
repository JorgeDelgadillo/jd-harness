use super::*;

impl CliTurn {
    pub(super) async fn claude(
        &mut self,
        cli: &mut Process,
        remote: Option<String>,
        prompt: &str,
    ) -> Result<(), String> {
        cli.send(json!({"type":"user","message":{"role":"user","content":prompt},"parent_tool_use_id":null})).await?;
        let mut partial = false;
        let mut saved = false;
        loop {
            let msg = cli.read().await?;
            if !saved && let Some(id) = msg["session_id"].as_str().filter(|s| !s.is_empty()) {
                if remote.as_deref().is_some_and(|old| old != id) {
                    return Err("Unexpected Claude Code session".into());
                }
                self.save_remote(id)?;
                saved = true;
            }
            match msg["type"].as_str() {
                Some("system") if msg["subtype"] == "init" => {
                    if let Some(model) = msg["model"].as_str() {
                        self.model = model.to_owned();
                    }
                }
                Some("control_request") => {
                    let req = &msg["request"];
                    let id = &msg["request_id"];
                    let reply = if req["subtype"] == "can_use_tool" {
                        let allowed = self
                            .approve(
                                req["tool_use_id"].as_str().unwrap_or_default(),
                                req["tool_name"].as_str().unwrap_or("Claude Code"),
                                req["input"].clone(),
                            )
                            .await;
                        let answer = if allowed {
                            json!({"behavior":"allow","updatedInput":req["input"]})
                        } else {
                            json!({"behavior":"deny","message":"Permission denied"})
                        };
                        json!({"subtype":"success","request_id":id,"response":answer})
                    } else {
                        json!({"subtype":"error","request_id":id,"error":"Unsupported host request"})
                    };
                    cli.send(json!({"type":"control_response","response":reply}))
                        .await?;
                }
                Some("stream_event") if msg["parent_tool_use_id"].is_null() => {
                    let ev = &msg["event"];
                    if ev["type"] == "message_start" {
                        partial = false;
                    }
                    if ev["type"] == "content_block_delta" {
                        let delta = &ev["delta"];
                        if let Some(text) = delta["text"].as_str() {
                            partial = true;
                            self.delta(text, false);
                        }
                        if let Some(text) = delta["thinking"].as_str() {
                            self.delta(text, true);
                        }
                    }
                }
                Some("assistant" | "user") => {
                    if let Some(blocks) = msg.pointer("/message/content").and_then(Value::as_array)
                    {
                        for block in blocks {
                            match block["type"].as_str() {
                                Some("text")
                                    if msg["type"] == "assistant"
                                        && !partial
                                        && msg["parent_tool_use_id"].is_null() =>
                                {
                                    self.delta(block["text"].as_str().unwrap_or_default(), false);
                                }
                                Some("tool_use") => self.tool(
                                    block["id"].as_str().unwrap_or_default(),
                                    block["name"].as_str().unwrap_or("tool"),
                                    block["input"].clone(),
                                ),
                                Some("tool_result") => {
                                    let content = &block["content"];
                                    let text = content
                                        .as_str()
                                        .map(str::to_owned)
                                        .unwrap_or_else(|| content.to_string());
                                    self.finish_tool(
                                        block["tool_use_id"].as_str().unwrap_or_default(),
                                        &text,
                                        block["is_error"] == true,
                                    );
                                }
                                _ => {}
                            }
                        }
                    }
                }
                Some("result") => {
                    let u = &msg["usage"];
                    if let Some(input_tokens) = u["input_tokens"].as_i64() {
                        self.usage = Some(Usage {
                            input_tokens,
                            output_tokens: u["output_tokens"].as_i64().unwrap_or_default(),
                        });
                        self.cost = msg["total_cost_usd"].as_f64();
                    }
                    if msg["is_error"] == true || msg["subtype"] != "success" {
                        return Err(msg["result"]
                            .as_str()
                            .or_else(|| msg.pointer("/errors/0").and_then(Value::as_str))
                            .unwrap_or(
                                "Claude Code failed. Check your login with claude auth status.",
                            )
                            .into());
                    }
                    if self.text.is_empty() {
                        self.delta(msg["result"].as_str().unwrap_or_default(), false);
                    }
                    return Ok(());
                }
                _ => {}
            }
        }
    }
}
