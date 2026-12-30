import { AttachmentContext } from './attachment-context.js'
import { patchAttachmentStore } from './attachment-router.js'
import { isIncognito } from './ids.js'

export function patchToolDispatch(tools, context, pool) {
  // Legacy DSH (<= 0.2.x) exposed a single-execution dispatch hook.
  const legacy = tools?.dispatchScheduledExecution
  if (typeof legacy === 'function') {
    async function wrappedLegacy(exec) {
      const id = exec?.agent?.session?.id
      if (typeof id !== 'string' || !id) throw new Error('tool session is missing')
      if (!isIncognito(id)) return legacy.call(this, exec)
      return pool.withToolExecution(id, () => context.run(id, () => legacy.call(this, exec)))
    }
    tools.dispatchScheduledExecution = wrappedLegacy
    if (tools.dispatchScheduledExecution !== wrappedLegacy) throw new Error('could not wrap tool dispatch lifecycle')
    return () => { if (tools.dispatchScheduledExecution === wrappedLegacy) tools.dispatchScheduledExecution = legacy }
  }
  // DSH 0.4 replaced the single-execution dispatch hook with the batch
  // `tools.execute(input)`. Keep the incognito lease and ownership context
  // around the whole batch so every tool call in it sees the same session.
  const original = tools?.execute
  if (typeof original !== 'function') throw new Error('missing tool dispatch lifecycle')
  async function wrapped(input) {
    const id = input?.agent?.session?.id
    if (typeof id !== 'string' || !id) return original.call(this, input)
    if (!isIncognito(id)) return original.call(this, input)
    return pool.withToolExecution(id, () => context.run(id, () => original.call(this, input)))
  }
  tools.execute = wrapped
  if (tools.execute !== wrapped) throw new Error('could not wrap tool dispatch lifecycle')
  return () => { if (tools.execute === wrapped) tools.execute = original }
}

// Patch as one transaction: partial routing must never be treated as ready.
export function installAttachmentHooks({ attachments, sessionController, fileUploads, commands, llm, tools, pool }) {
  const context = new AttachmentContext()
  const undo = []
  try {
    undo.push(patchAttachmentStore(attachments, context, pool))
    for (const method of ['prompt', 'attachment', 'updateQueue']) {
      undo.push(context.wrap(sessionController, method, request => request?.sessionId))
    }
    undo.push(context.wrap(fileUploads, 'upload', agent => agent?.session?.id))
    undo.push(context.wrap(fileUploads, 'uploadStream', request => request?.sessionId))
    undo.push(context.wrap(commands, 'execute', agent => agent?.session?.id))
    undo.push(context.wrap(llm, 'stream', options => options?.sessionId))
    undo.push(context.wrapPreparedCalls(llm))
    undo.push(patchToolDispatch(tools, context, pool))
  } catch (error) {
    for (const restore of undo.reverse()) restore()
    throw error
  }
  return { context, restore() { for (const restore of undo.reverse()) restore() } }
}
