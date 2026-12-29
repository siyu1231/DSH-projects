/**
 * Thin adapter over dsh-remote's host API (apiVersion 1). Rest of the plugin only sees these methods, so a missing,
 * older or partially implemented dshRemote simply turns remote directory selection off.
 */

export const REMOTE_UNAVAILABLE = '远程目录选择不可用'
const REQUIRED = ['listMachines', 'listRemoteProjects', 'listDir', 'pickRemoteWorkspace', 'listWorkspaceMirrors']

function samePath(a, b) {
  const clean = value => value.trim().replace(/[\\/]+$/, '')
  const left = clean(a), right = clean(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

export class RemoteDirectory {
  constructor(ctx) {
    this.ctx = ctx
  }

  api() {
    try {
      const api = this.ctx?.get?.('dshRemote')
      if (!api || api.apiVersion !== 1) return null
      return REQUIRED.every(name => typeof api[name] === 'function') ? api : null
    } catch {
      return null
    }
  }

  requireApi() {
    const api = this.api()
    if (!api) throw new Error(REMOTE_UNAVAILABLE)
    return api
  }

  async overview() {
    const api = this.api()
    if (!api) return { available: false }
    try {
      const [hosts, recentProjects] = await Promise.all([api.listMachines(), api.listRemoteProjects()])
      if (!hosts || !Array.isArray(hosts.machines) || !Array.isArray(recentProjects)) return { available: false }
      return { available: true, machines: hosts.machines, recentProjects }
    } catch (error) {
      this.warn(error)
      return { available: false }
    }
  }

  async browse({ machineId, path } = {}) {
    const api = this.requireApi()
    const id = typeof machineId === 'string' ? machineId.trim() : ''
    if (!id) throw new Error('缺少远程主机')
    return api.listDir({ machineId: id, path: typeof path === 'string' ? path : '' })
  }

  async choose({ machineId, remotePath } = {}) {
    const api = this.requireApi()
    const id = typeof machineId === 'string' ? machineId.trim() : ''
    const target = typeof remotePath === 'string' ? remotePath.trim() : ''
    if (!id) throw new Error('缺少远程主机')
    if (!target) throw new Error('远程路径不能为空')
    // #20: the project stores only the local mirror as its cwd; never register a DSH workspace or return the mirror's workspace/status.
    const result = await api.pickRemoteWorkspace({ machineId: id, remotePath: target, registerWorkspace: false })
    if (!result || typeof result.localMirror !== 'string' || !result.localMirror) throw new Error('远程目录选择失败：未返回本机镜像路径')
    const chosenId = String(result.machineId || id)
    let machineName = chosenId
    try {
      const list = await api.listMachines()
      const machine = (Array.isArray(list?.machines) ? list.machines : []).find(item => item && String(item.id) === chosenId)
      if (machine) machineName = String(machine.name || machine.host || chosenId)
    } catch {
      // The mirror already exists; display falls back to the machine id.
    }
    return {
      machineId: chosenId,
      machineName,
      remotePath: String(result.remotePath || target),
      localMirror: result.localMirror,
    }
  }

  /** Resolve a cwd to its remote mirror synchronously when dshRemote is unavailable, otherwise as a Promise; rejects when the mirror query fails. */
  mirrorFor(cwd) {
    const api = this.api()
    if (!api || typeof cwd !== 'string' || !cwd.trim()) return null
    let pending
    try {
      pending = api.listWorkspaceMirrors()
    } catch (error) {
      this.warn(error)
      return Promise.reject(error)
    }
    return Promise.resolve(pending).then(
      mirrors => {
        if (!Array.isArray(mirrors)) throw new Error('远程镜像列表格式不正确')
        const found = mirrors.find(mirror => mirror && typeof mirror.localMirror === 'string' && samePath(mirror.localMirror, cwd))
        return found ? remoteInfo(found) : null
      },
    ).catch(error => {
      this.warn(error)
      throw error
    })
  }

  /** Resolve every project cwd from one live mirror listing; failures degrade to local paths. */
  async remotesFor(cwds) {
    const result = new Map()
    const api = this.api()
    if (!api) return result
    const wanted = [...new Set((Array.isArray(cwds) ? cwds : []).filter(cwd => typeof cwd === 'string' && cwd.trim()))]
    if (!wanted.length) return result
    let mirrors
    try {
      mirrors = await api.listWorkspaceMirrors()
    } catch (error) {
      this.warn(error)
      return result
    }
    const list = Array.isArray(mirrors) ? mirrors : []
    for (const cwd of wanted) {
      const found = list.find(mirror => mirror && typeof mirror.localMirror === 'string' && samePath(mirror.localMirror, cwd))
      if (found) result.set(cwd, remoteInfo(found))
    }
    return result
  }

  warn(error) {
    try {
      this.ctx?.logger?.warn?.('mira-projects: could not read remote mirrors', error)
    } catch {
      // Logging must never block local project creation.
    }
  }
}

function remoteInfo(found) {
  return {
    machineId: found.machineId ?? null,
    machineName: found.machineName || found.host || '',
    host: found.host || '',
    username: found.username || '',
    remotePath: found.remotePath || '',
  }
}
