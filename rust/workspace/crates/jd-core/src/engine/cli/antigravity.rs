//! Google Antigravity CLI over Agent Client Protocol v1.
use super::*;

// "agy models" prints IDs and optional display names, preceded by progress text.
// Avoid creating blank ACP sessions just to populate the picker.
pub(super) fn models(output: &str) -> Result<Vec<Value>, String> {
    let mut models = Vec::new();
    for line in output.lines().map(str::trim) {
        let (id, label) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
        if id.is_empty()
            || id.starts_with('-')
            || !id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_./".contains(&b))
            || id == "default"
        {
            continue;
        }
        let name = if label.trim().is_empty() {
            id
        } else {
            label.trim()
        };
        models.push(json!({"id":id,"name":name,"contextLength":null,"inputPricePerMTok":null,"outputPricePerMTok":null}));
    }
    if models.is_empty() {
        return Err("No Antigravity models returned".into());
    }
    Ok(models)
}

fn model_option(session: &Value) -> Option<&Value> {
    session["configOptions"]
        .as_array()?
        .iter()
        .find(|option| option["category"] == "model" || option["id"] == "model")
}

fn permission_option(params: &Value, kind: &str) -> Option<String> {
    params["options"]
        .as_array()?
        .iter()
        .find(|o| o["kind"] == kind)?["optionId"]
        .as_str()
        .map(str::to_owned)
}

impl CliTurn {
    async fn agy_permission(&self, params: &Value) -> Value {
        let tool = &params["toolCall"];
        let allow = permission_option(params, "allow_once");
        let input = tool
            .get("rawInput")
            .filter(|v| !v.is_null())
            .unwrap_or(tool);
        let selected = if allow.is_some()
            && self
                .approve(
                    tool["toolCallId"].as_str().unwrap_or_default(),
                    tool["title"].as_str().unwrap_or("Antigravity tool"),
                    input.clone(),
                )
                .await
        {
            allow
        } else {
            permission_option(params, "reject_once")
        };
        match selected {
            Some(id) if !self.cancel.is_cancelled() => {
                json!({"outcome":{"outcome":"selected","optionId":id}})
            }
            _ => json!({"outcome":{"outcome":"cancelled"}}),
        }
    }

    fn agy_update(&mut self, update: &Value) {
        match update["sessionUpdate"].as_str() {
            Some(kind @ ("agent_message_chunk" | "agent_thought_chunk")) => {
                if let Some(text) = update["content"]["text"].as_str() {
                    self.delta(text, kind == "agent_thought_chunk");
                }
            }
            Some("tool_call" | "tool_call_update") => {
                let Some(id) = update["toolCallId"].as_str() else {
                    return;
                };
                if !self.calls.contains_key(id) {
                    let name = update["title"]
                        .as_str()
                        .or_else(|| update["kind"].as_str())
                        .unwrap_or("Antigravity tool");
                    self.tool(id, name, update["rawInput"].clone());
                }
                if let Some(status @ ("completed" | "failed")) = update["status"].as_str() {
                    let output = update["rawOutput"]
                        .as_str()
                        .map(str::to_owned)
                        .or_else(|| {
                            update
                                .get("rawOutput")
                                .or_else(|| update.get("content"))
                                .map(Value::to_string)
                        })
                        .unwrap_or_default();
                    self.finish_tool(id, &output, status == "failed");
                }
            }
            _ => {}
        }
    }

    async fn agy_session(
        &mut self,
        cli: &mut Process,
        remote: Option<String>,
        init: &Value,
    ) -> Result<String, String> {
        if init["protocolVersion"] != 1 {
            return Err("Unsupported Antigravity ACP version".into());
        }
        let mut params = json!({"cwd": self.session.workdir, "mcpServers":[]});
        let method = if let Some(id) = &remote {
            if init["agentCapabilities"]["loadSession"] != true {
                return Err("This version of agy cannot reload conversations".into());
            }
            params["sessionId"] = json!(id);
            "session/load"
        } else {
            "session/new"
        };
        // rpc discards session/update history replayed while loading the thread.
        let session = cli.rpc(2, method, params).await?;
        let id = remote
            .as_deref()
            .or_else(|| session["sessionId"].as_str())
            .ok_or("Missing Antigravity session ID")?;
        if session["sessionId"].as_str().is_some_and(|s| s != id) {
            return Err("Unexpected Antigravity session ID".into());
        }
        self.save_remote(id)?;
        let option = model_option(&session);
        let current = option
            .and_then(|o| o["currentValue"].as_str())
            .or_else(|| session["models"]["currentModelId"].as_str());
        if let Some(model) = &self.session.cli_model {
            if current != Some(model.as_str()) {
                if let Some(key) = option.and_then(|o| o["id"].as_str()) {
                    cli.rpc(
                        3,
                        "session/set_config_option",
                        json!({"sessionId":id,"configId":key,"value":model}),
                    )
                    .await?;
                } else {
                    cli.rpc(
                        3,
                        "session/set_model",
                        json!({"sessionId":id,"modelId":model}),
                    )
                    .await?;
                }
            }
        } else if let Some(model) = current {
            self.model = model.to_owned();
        }
        Ok(id.to_owned())
    }

    pub(super) async fn antigravity(
        &mut self,
        cli: &mut Process,
        remote: Option<String>,
        prompt: &str,
        init: &Value,
    ) -> Result<(), String> {
        let id = tokio::time::timeout(Duration::from_secs(45), self.agy_session(cli, remote, init))
            .await
            .map_err(|_| "Antigravity session startup timed out")??;
        cli.send(json!({"method":"session/prompt","id":4,"params":{
            "sessionId":id,"prompt":[{"type":"text","text":prompt}]
        }}))
        .await?;
        loop {
            let msg = tokio::select! {
                biased;
                _=self.cancel.cancelled()=>{
                    let _ = cli.send(json!({"method":"session/cancel","params":{"sessionId":id}})).await;
                    return Ok(());
                }
                msg=cli.read()=>msg?,
            };
            let params = &msg["params"];
            if let Some(method) = msg["method"].as_str() {
                if !msg["id"].is_null() {
                    if method == "session/request_permission" && params["sessionId"] == id {
                        let result = self.agy_permission(params).await;
                        cli.send(json!({"id":msg["id"],"result":result})).await?;
                    } else {
                        cli.unsupported(&msg).await?;
                    }
                } else if method == "session/update" && params["sessionId"] == id {
                    self.agy_update(&params["update"]);
                }
                continue;
            }
            if msg["id"] != 4 {
                continue;
            }
            if let Some(err) = msg.get("error") {
                return Err(err["message"]
                    .as_str()
                    .unwrap_or("Antigravity prompt failed")
                    .into());
            }
            let result = &msg["result"];
            let usage = result
                .pointer("/_meta/antigravity/turnUsage")
                .unwrap_or(&result["usage"]);
            if let (Some(input_tokens), Some(output_tokens)) = (
                usage["inputTokens"].as_i64(),
                usage["outputTokens"].as_i64(),
            ) {
                self.usage = Some(Usage {
                    input_tokens,
                    output_tokens,
                });
            }
            return match result["stopReason"].as_str() {
                Some("end_turn") => Ok(()),
                Some(reason) => Err(format!("Antigravity stopped: {reason}")),
                None => Err("Antigravity returned no stop reason".into()),
            };
        }
    }
}
