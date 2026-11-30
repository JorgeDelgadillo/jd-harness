import type { CoreRequestMap } from "@jd/contracts";
import type { Engine } from "./engine";
import { EngineError } from "./types";

/** Wire-level dispatch: method names map 1:1 onto engine methods. */
export async function dispatchCommand(
  engine: Engine,
  method: string,
  params: unknown,
): Promise<unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "project.list":
      return engine.listProjects();
    case "project.create":
      return engine.createProject(p as CoreRequestMap["project.create"]);
    case "project.delete":
      return engine.deleteProject(p as CoreRequestMap["project.delete"]);
    case "session.create":
      return engine.createSession(p as CoreRequestMap["session.create"]);
    case "session.list":
      return engine.listSessions();
    case "session.open":
      return engine.openSession(p as CoreRequestMap["session.open"]);
    case "session.delete":
      return engine.deleteSession(p as CoreRequestMap["session.delete"]);
    case "message.send":
      return engine.sendMessage(p as CoreRequestMap["message.send"]);
    case "turn.abort":
      return engine.abortTurn(p as CoreRequestMap["turn.abort"]);
    case "permission.respond":
      return engine.respondPermission(p as CoreRequestMap["permission.respond"]);
    case "config.get":
      return engine.getConfig();
    case "config.setModel":
      return engine.setModel(p as CoreRequestMap["config.setModel"]);
    case "config.setProvider":
      return engine.setProvider(p as CoreRequestMap["config.setProvider"]);
    case "config.setPermissionMode":
      return engine.setPermissionMode(p as CoreRequestMap["config.setPermissionMode"]);
    case "config.setBackend":
      return engine.setBackend(p as CoreRequestMap["config.setBackend"]);
    case "config.setOpenCodeModel":
      return engine.setOpenCodeModel(p as CoreRequestMap["config.setOpenCodeModel"]);
    case "opencode.status":
      return engine.openCodeStatus();
    case "opencode.refresh":
      return engine.refreshOpenCode(
        typeof p["directory"] === "string" ? p["directory"] : undefined,
      );
    case "opencode.restart":
      return engine.restartOpenCode(
        typeof p["directory"] === "string" ? p["directory"] : undefined,
      );
    case "opencode.account.activate":
      return engine.activateOpenCodeAccount(String(p["credentialId"] ?? ""));
    case "opencode.account.remove":
      return engine.removeOpenCodeAccount(String(p["credentialId"] ?? ""));
    case "opencode.models":
      return engine.listOpenCodeModels(
        typeof p["directory"] === "string" ? p["directory"] : undefined,
      );
    case "opencode.login.start":
      return engine.startOpenCodeLogin(
        typeof p["directory"] === "string" ? p["directory"] : undefined,
      );
    case "opencode.login.status":
      return engine.openCodeLoginStatus(p as unknown as CoreRequestMap["opencode.login.status"]);
    case "opencode.login.complete":
      return engine.completeOpenCodeLogin(
        p as unknown as CoreRequestMap["opencode.login.complete"],
      );
    case "opencode.login.cancel":
      return engine.cancelOpenCodeLogin(p as unknown as CoreRequestMap["opencode.login.cancel"]);
    case "models.list":
      return engine.listModels();
    case "usage.get":
      return engine.getUsage(p as CoreRequestMap["usage.get"]);
    case "session.search":
      return engine.searchSessions(p as CoreRequestMap["session.search"]);
    case "session.branch":
      return engine.branchSession(p as CoreRequestMap["session.branch"]);
    case "session.export":
      return engine.exportSession(p as CoreRequestMap["session.export"]);
    case "session.setOpenCodeModel":
      return engine.setSessionOpenCodeModel(
        p as unknown as CoreRequestMap["session.setOpenCodeModel"],
      );
    case "session.setBackend":
      return engine.setSessionBackend(p as unknown as CoreRequestMap["session.setBackend"]);
    case "files.list":
      return engine.listFiles(p as CoreRequestMap["files.list"]);
    case "files.read":
      return engine.readFile(p as CoreRequestMap["files.read"]);
    case "git.status":
      return engine.gitStatus(p as CoreRequestMap["git.status"]);
    case "git.diff":
      return engine.gitDiff(p as CoreRequestMap["git.diff"]);
    case "mcp.servers.list":
      return engine.mcpList();
    case "mcp.tools.list":
      return engine.mcpToolsList(p as CoreRequestMap["mcp.tools.list"]);
    case "mcp.server.add":
      return engine.mcpAdd(p as CoreRequestMap["mcp.server.add"]);
    case "mcp.server.remove":
      return engine.mcpRemove(p as CoreRequestMap["mcp.server.remove"]);
    case "mcp.server.restart":
      return engine.mcpRestart(p as CoreRequestMap["mcp.server.restart"]);
    case "mcp.server.authorize":
      return engine.mcpAuthorize(p as CoreRequestMap["mcp.server.authorize"]);
    case "mcp.elicitation.respond":
      return engine.mcpRespondElicitation(
        p as unknown as CoreRequestMap["mcp.elicitation.respond"],
      );
    case "session.mcp.get":
      return engine.getSessionMcp(p as CoreRequestMap["session.mcp.get"]);
    case "session.mcp.set":
      return engine.setSessionMcp(p as CoreRequestMap["session.mcp.set"]);
    case "skills.list":
      return engine.listSkills(p as CoreRequestMap["skills.list"]);
    case "session.skills.set":
      return engine.setSessionSkill(p as CoreRequestMap["session.skills.set"]);
    case "session.taskState.get":
      return engine.getTaskState(p as CoreRequestMap["session.taskState.get"]);
    case "session.taskState.set":
      return engine.setTaskState(p as CoreRequestMap["session.taskState.set"]);
    case "session.artifacts.list":
      return engine.listArtifacts(p as CoreRequestMap["session.artifacts.list"]);
    case "session.artifact.read":
      return engine.readArtifact(p as CoreRequestMap["session.artifact.read"]);
    case "btw.list":
      return engine.listBtwThreads(p as CoreRequestMap["btw.list"]);
    case "btw.create":
      return engine.createBtwThread(p as CoreRequestMap["btw.create"]);
    case "btw.open":
      return engine.openBtwThread(p as CoreRequestMap["btw.open"]);
    case "btw.send":
      return engine.sendBtwMessage(p as CoreRequestMap["btw.send"]);
    case "btw.abort":
      return engine.abortBtwTurn(p as CoreRequestMap["btw.abort"]);
    case "btw.clear":
      return engine.clearBtwThread(p as CoreRequestMap["btw.clear"]);
    case "btw.delete":
      return engine.deleteBtwThread(p as CoreRequestMap["btw.delete"]);
    case "btw.handoff":
      return engine.handoffBtwThread(p as CoreRequestMap["btw.handoff"]);
    case "session.metrics.get":
      return engine.getSessionMetrics(p as CoreRequestMap["session.metrics.get"]);
    default:
      throw new EngineError("unknown_method", `Unknown core method: ${method}`);
  }
}
