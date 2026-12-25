export type ChatTurnQueue = { chatTurns: Map<string, Promise<void>> }

/**
 * Runs `task` after any turn already queued for the same chat. Chats stay
 * independent, and a failed turn must not block the next one.
 */
export function enqueueChatTurn(
	state: ChatTurnQueue,
	chatId: string,
	task: () => Promise<void>,
): Promise<void> {
	const previous = state.chatTurns.get(chatId) ?? Promise.resolve()
	const tail = previous.catch(() => {}).then(task)
	state.chatTurns.set(chatId, tail)
	return tail.finally(() => {
		if (state.chatTurns.get(chatId) === tail) state.chatTurns.delete(chatId)
	})
}

export interface PendingChatTurn {
	task: () => Promise<void>
	resolve: () => void
	reject: (error: unknown) => void
	/** Priority turns with the same key collapse to the newest queued one. */
	coalesceKey?: string
}

export interface LatestChatTurnQueue {
	running: Map<string, Promise<void>>
	pending: Map<string, PendingChatTurn>
	priority?: Map<string, PendingChatTurn[]>
}

export interface LatestChatTurnOptions {
	priority?: boolean
	/** Replaces an already queued priority turn with the same key (chat/topic). */
	coalesce?: string
}

/** Bound the priority backlog per chat; oldest coalescable entries are dropped first. */
export const MAX_PRIORITY_TURNS = 6

export function createLatestChatTurnQueue(): LatestChatTurnQueue {
	return {
		running: new Map(),
		pending: new Map(),
		priority: new Map(),
	}
}

function takeNextTurn(queue: LatestChatTurnQueue, chatId: string): PendingChatTurn | undefined {
	const urgent = queue.priority?.get(chatId)
	if (urgent?.length) {
		const next = urgent.shift()
		if (!urgent.length) queue.priority?.delete(chatId)
		return next
	}
	const next = queue.pending.get(chatId)
	queue.pending.delete(chatId)
	return next
}

function runLatestTurn(queue: LatestChatTurnQueue, chatId: string, first: PendingChatTurn): void {
	const loop = async (): Promise<void> => {
		let current = first
		while (true) {
			try {
				await current.task()
				current.resolve()
			} catch (error) {
				current.reject(error)
			}
			const next = takeNextTurn(queue, chatId)
			if (!next) {
				queue.running.delete(chatId)
				return
			}
			current = next
		}
	}
	// Reserve the chat before invoking a task that could throw or enqueue synchronously.
	const runner = Promise.withResolvers<void>()
	queue.running.set(chatId, runner.promise)
	runner.resolve(loop())
}

/**
 * One worker per chat. Priority turns run FIFO before the newest background
 * turn. Replaced background callers resolve without running their tasks.
 * Priority turns with the same `coalesce` key replace the queued older one,
 * and the pending priority depth is capped per chat.
 */
export function enqueueLatestChatTurn(
	queue: LatestChatTurnQueue,
	chatId: string,
	task: () => Promise<void>,
	options: LatestChatTurnOptions = {},
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const entry: PendingChatTurn = { task, resolve, reject, coalesceKey: options.coalesce }
		if (!queue.running.has(chatId)) {
			runLatestTurn(queue, chatId, entry)
			return
		}
		if (options.priority) {
			queue.priority ??= new Map()
			const turns = queue.priority.get(chatId) ?? []
			if (options.coalesce !== undefined) {
				const replaced = turns.findIndex((turn) => turn.coalesceKey === options.coalesce)
				if (replaced >= 0) {
					const [older] = turns.splice(replaced, 1)
					older?.resolve()
				}
			}
			turns.push(entry)
			while (turns.length > MAX_PRIORITY_TURNS) {
				const soft = turns.findIndex((turn) => turn.coalesceKey !== undefined)
				const [dropped] = turns.splice(Math.max(soft, 0), 1)
				dropped?.resolve()
			}
			queue.priority.set(chatId, turns)
			return
		}
		queue.pending.get(chatId)?.resolve()
		queue.pending.set(chatId, entry)
	})
}

export function clearLatestChatTurnQueue(queue: LatestChatTurnQueue): void {
	if (queue.priority) {
		for (const turns of queue.priority.values()) {
			for (const turn of turns) turn.resolve()
		}
		queue.priority.clear()
	}
	for (const pending of queue.pending.values()) {
		pending.resolve()
	}
	queue.pending.clear()
}
