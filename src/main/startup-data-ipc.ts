/** 启动页面的 Project、default 对话与 Provider 只读 IPC。 */

import { join } from "node:path"
import { SESSION_RUNTIME_DATABASE_FILE } from "../../runtime/session/src/event-log.ts"
import { listArchivedSessionIds } from "../../runtime/session/src/session-status.ts"
import type { ConfigFilePaths } from "./config-files.ts"
import { listProviders, readDefaultModel } from "./provider-store.ts"
import { listProjectWorkspaces, readDefaultWorkspace, reconcileWorkspaceSessions } from "./workspace-store.ts"
import type { IpcMainHandlePort } from "./session-ipc.ts"
import { STARTUP_DATA_IPC_CHANNELS } from "../preload/session-api.ts"
import type {
  ProjectSummary,
  ProviderSummary,
  SessionSummary,
} from "../preload/session-api.ts"

/**
 * 注册三个无参数的数据查询 handler；每次调用都重新读取当前数据库。
 * @param ipcMain Electron 主进程 IPC 注册端口。
 * @param paths 启动阶段已确定的工作区与 Provider 数据库路径。
 * @throws Error 当 channel 重复注册时由 IPC 实现抛出；查询错误由 handler 传给调用方。
 */
export function registerStartupDataIpcHandlers(
  ipcMain: IpcMainHandlePort,
  paths: Pick<ConfigFilePaths, "workspaceDatabasePath" | "providerDatabasePath"> & Partial<Pick<ConfigFilePaths, "rootDir" | "metaDatabasePath">>,
): void {
  ipcMain.handle(STARTUP_DATA_IPC_CHANNELS.listProjects, async (): Promise<ProjectSummary[]> => {
    const projects = listProjectWorkspaces(paths.workspaceDatabasePath)
    if (paths.rootDir && paths.metaDatabasePath) for (const project of projects) {
      await reconcileWorkspaceSessions({ ...paths, rootDir: paths.rootDir, metaDatabasePath: paths.metaDatabasePath }, project.id)
    }
    const archived = paths.rootDir ? listArchivedSessionIds(join(paths.rootDir, SESSION_RUNTIME_DATABASE_FILE)) : undefined
    return listProjectWorkspaces(paths.workspaceDatabasePath).map((project) => ({
      projectId: project.id,
      name: project.name,
      updatedAt: project.updatedAt,
      directories: project.directories,
      sessions: project.sessions.filter((session) => !archived?.get(project.id)?.has(session.id)).map((session) => ({
        sessionId: session.id,
        name: session.name,
        updatedAt: session.updatedAt,
      })),
    }))
  })

  ipcMain.handle(STARTUP_DATA_IPC_CHANNELS.listDefaultSessions, async (): Promise<SessionSummary[]> => {
    if (paths.rootDir && paths.metaDatabasePath) {
      await reconcileWorkspaceSessions({ ...paths, rootDir: paths.rootDir, metaDatabasePath: paths.metaDatabasePath }, "default")
    }
    const archived = paths.rootDir ? listArchivedSessionIds(join(paths.rootDir, SESSION_RUNTIME_DATABASE_FILE)).get("default") : undefined
    return readDefaultWorkspace(paths.workspaceDatabasePath).sessions.filter((session) => !archived?.has(session.id)).map((session) => ({
      sessionId: session.id,
      name: session.name,
      updatedAt: session.updatedAt,
    }))
  })

  ipcMain.handle(STARTUP_DATA_IPC_CHANNELS.listProviders, (): ProviderSummary[] => {
    const providers = listProviders(paths.providerDatabasePath)
    const defaultModel = readDefaultModel(paths.providerDatabasePath)
    return providers.map((provider) => {
      let defaultIncluded = false
      return {
        providerId: provider.id,
        name: provider.name,
        type: provider.type,
        protocol: provider.protocol,
        ...(provider.baseURL === undefined ? {} : { baseURL: provider.baseURL }),
        models: provider.models.map((model) => {
          const isDefault = !defaultIncluded && model.modelId === defaultModel?.modelId && provider.id === defaultModel.providerId
          if (isDefault) defaultIncluded = true
          return {
            modelId: model.modelId,
            name: model.name,
            contextWindow: model.contextWindow,
            maxOutputTokens: model.maxOutputTokens,
            supportsReasoning: model.supportsReasoning,
            reasoningLevels: model.reasoningLevels,
            reasoningField: model.reasoningField,
            isDefault,
          }
        }),
      }
    })
  })
}
