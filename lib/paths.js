import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 每台机器的 DSH 数据目录可能不同，按优先级探测。 */
function resolveHome() {
  const envHome = process.env.DSH_HOME
  if (typeof envHome === 'string' && envHome.trim() !== '') return envHome.trim()
  const profileDir = process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir.trim() !== '') {
    // <home>/profiles/<name> → 去掉两级
    return dirname(dirname(profileDir.trim()))
  }
  return join(homedir(), '.dsh')
}

/** 为本实例解析出一套路径；config.home / config.sessionsRoot 可覆盖。 */
function resolvePaths(config) {
  let home = resolveHome()
  if (typeof config.home === 'string' && config.home.trim() !== '') home = config.home.trim()
  let sessions = join(home, 'sessions')
  if (typeof config.sessionsRoot === 'string' && config.sessionsRoot.trim() !== '') {
    sessions = config.sessionsRoot.trim()
  }
  return {
    home,
    registry: join(home, 'storages', 'workspace.json'),
    sessions,
    projcache: join(home, 'storages', 'session_projcache', 'sessions'),
    stateFile: join(home, 'auto-archive-cleaner', 'state.json'),
    trash: join(home, 'auto-archive-cleaner', 'trash'),
  }
}

export { resolveHome, resolvePaths }
