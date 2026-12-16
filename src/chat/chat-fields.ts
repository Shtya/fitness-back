/** Columns of `users` that other people in a conversation must never receive. */
const PRIVATE = new Set(['expoPushTokens', 'chatSettings', 'password', 'resetPasswordToken', 'resetPasswordExpires']);

/** A copy without them, however deep the user is inside (participants, last message, replies). */
export function withoutPrivateFields<T>(value: T): T {
	if (Array.isArray(value)) return value.map(withoutPrivateFields) as T;
	if (!value || typeof value !== 'object' || value instanceof Date) return value;
	const out: Record<string, unknown> = {};
	for (const [key, field] of Object.entries(value)) {
		if (!PRIVATE.has(key)) out[key] = withoutPrivateFields(field);
	}
	return out as T;
}
