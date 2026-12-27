use super::*;
use std::collections::HashSet;

impl CliTurn {
    pub(super) async fn codex(
        &mut self,
        cli: &mut Process,
        remote: Option<String>,
        prompt: &str,
    ) -> Result<(), String> {
        let mut params = json!({"cwd":self.session.workdir,"sandbox":"workspace-write","approvalPolicy":"on-request"});
        if let Some(model) = &self.session.cli_model {
            params["model"] = json!(model);
        }
        let method = if let Some(id) = &remote {
            params["threadId"] = json!(id);
            "thread/resume"
        } else {
            "thread/start"
        };
        let result = tokio::time::timeout(Duration::from_secs(45), cli.rpc(2, method, params))
            .await
            .map_err(|_| "Codex thread startup timed out")??;
        let thread = result["thread"]["id"]
            .as_str()
            .ok_or("Codex did not return a thread")?;
        if remote.as_deref().is_some_and(|id| id != thread) {
            return Err("Unexpected Codex thread".into());
        }
        self.save_remote(thread)?;
        if let Some(model) = result["model"].as_str() {
            self.model = model.to_string();
        }
        let input =
            json!({"threadId":thread,"input":[{"type":"text","text":prompt,"text_elements":[]}]});
        cli.send(json!({"method":"turn/start","id":3,"params":input}))
            .await?;
        let mut streamed = HashSet::new();
        let mut turn_id = None;
        // A resumed thread can replay its last usage notification before
        // the first new response. Count only the increase in thread totals.
        let previous = self
            .db()
            .get_session_usage(&self.session.id)
            .map_err(|e| e.to_string())?;
        loop {
            let msg = cli.read().await?;
            let Some(method) = msg["method"].as_str() else {
                if msg["id"] == 3 {
                    if let Some(err) = msg.get("error") {
                        return Err(err["message"]
                            .as_str()
                            .unwrap_or("Codex failed to start the turn")
                            .into());
                    }
                    turn_id = msg
                        .pointer("/result/turn/id")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                }
                continue;
            };
            let p = &msg["params"];
            if p["threadId"] != thread
                || turn_id
                    .as_deref()
                    .is_some_and(|id| p["turnId"].as_str().is_some_and(|t| t != id))
            {
                if !msg["id"].is_null() {
                    cli.unsupported(&msg).await?;
                }
                continue;
            }
            if !msg["id"].is_null() {
                match method {
                    "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                        let name = if method.contains("commandExecution") {
                            "bash"
                        } else {
                            "file change"
                        };
                        let allowed = self
                            .approve(p["itemId"].as_str().unwrap_or(""), name, p.clone())
                            .await;
                        cli.send(json!({"id":msg["id"],"result":{"decision":if allowed {"accept"}else{"decline"}}})).await?;
                    }
                    _ => cli.unsupported(&msg).await?,
                }
                continue;
            }
            match method {
                "item/agentMessage/delta" => {
                    if let Some(id) = p["itemId"].as_str() {
                        streamed.insert(id.to_owned());
                    }
                    self.delta(p["delta"].as_str().unwrap_or_default(), false);
                }
                "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                    self.delta(p["delta"].as_str().unwrap_or_default(), true)
                }
                "item/started" | "item/completed" => {
                    let item = &p["item"];
                    let Some(id) = item["id"].as_str() else {
                        continue;
                    };
                    let done = method == "item/completed";
                    let (name, input) = match item["type"].as_str() {
                        Some("agentMessage") if done && !streamed.contains(id) => {
                            self.delta(item["text"].as_str().unwrap_or_default(), false);
                            continue;
                        }
                        Some("commandExecution") => ("bash", json!({"command":item["command"]})),
                        Some("fileChange") => ("file change", item["changes"].clone()),
                        Some("mcpToolCall") => (
                            item["tool"].as_str().unwrap_or("MCP"),
                            item["arguments"].clone(),
                        ),
                        Some("webSearch") => ("web search", json!({"query":item["query"]})),
                        _ => continue,
                    };
                    if !self.calls.contains_key(id) {
                        self.tool(id, name, input);
                    }
                    if done {
                        let failed = matches!(item["status"].as_str(), Some("failed" | "declined"))
                            || item["exitCode"].as_i64().is_some_and(|n| n != 0);
                        let output = item["aggregatedOutput"]
                            .as_str()
                            .map(str::to_owned)
                            .or_else(|| item.get("result").map(Value::to_string))
                            .unwrap_or_default();
                        self.finish_tool(id, &output, failed);
                    }
                }
                "thread/tokenUsage/updated" => {
                    let total = &p["tokenUsage"]["total"];
                    let (Some(input), Some(output)) = (
                        total["inputTokens"].as_i64(),
                        total["outputTokens"].as_i64(),
                    ) else {
                        continue;
                    };
                    let input_tokens = input.saturating_sub(previous.input_tokens).max(0);
                    let output_tokens = output.saturating_sub(previous.output_tokens).max(0);
                    if input_tokens > 0 || output_tokens > 0 {
                        self.usage = Some(Usage {
                            input_tokens,
                            output_tokens,
                        });
                    }
                }
                "turn/completed" => {
                    let turn = &p["turn"];
                    if turn_id.as_deref().is_some_and(|id| turn["id"] != id) {
                        continue;
                    }
                    return match turn["status"].as_str() {
                        Some("completed") => Ok(()),
                        _ => Err(turn["error"]["message"]
                            .as_str()
                            .unwrap_or("Codex turn interrupted")
                            .to_owned()),
                    };
                }
                _ => {}
            }
        }
    }
}
