import { runtimeStoredValueByteLimit } from '../constants';

export { runtimeStoredValueByteLimit } from '../constants';

type Mode = 'bytes' | 'units' | 'embedded';

/**
 * Count the compact JSON produced for plain records and arrays. Embedded mode
 * counts the contents of that JSON inside another JSON string, without its
 * outer quotes. No serialized field or UTF-8 buffer is needed for strings.
 */
export function jsonSize(value: unknown, allowance = Infinity, mode: Mode = 'bytes'): number {
	let size = 0;
	const slash = mode === 'embedded' ? 2 : 1;
	const quote = mode === 'embedded' ? 2 : 1;
	const addString = (text: string): void => {
		size += 2 * quote;
		for (let index = 0; index < text.length && size <= allowance; index++) {
			const unit = text.charCodeAt(index);
			if (unit === 34 || unit === 92) size += 2 * slash;
			else if (unit < 32) size += slash + ((unit >= 8 && unit <= 10 || unit === 12 || unit === 13) ? 1 : 5);
			else if (unit >= 0xd800 && unit <= 0xdfff) {
				const next = text.charCodeAt(index + 1);
				if (unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
					size += mode === 'units' ? 2 : 4;
					index += 1;
				} else size += slash + 5;
			} else size += mode === 'units' || unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
		}
	};
	type Frame = { array: readonly unknown[]; index: number } | { record: Record<string, unknown>; keys: string[]; index: number; comma: boolean };
	const stack: Frame[] = [];
	const add = (item: unknown): void => {
		if (item == null) size += 4;
		else if (Array.isArray(item)) { size += 2; stack.push({ array: item, index: 0 }); }
		else if (typeof item === 'object') { size += 2; stack.push({ record: item as Record<string, unknown>, keys: Object.keys(item), index: 0, comma: false }); }
		else if (typeof item === 'string') addString(item);
		else if (typeof item === 'boolean') size += item ? 4 : 5;
		else if (typeof item === 'number') size += Number.isFinite(item) ? String(item).length : 4;
		else size += 4;
	};
	add(value);
	while (stack.length && size <= allowance) {
		const frame = stack.at(-1)!;
		if ('array' in frame) {
			if (frame.index === frame.array.length) { stack.pop(); continue; }
			if (frame.index) size += 1;
			add(frame.array[frame.index++]);
		} else {
			if (frame.index === frame.keys.length) { stack.pop(); continue; }
			const key = frame.keys[frame.index++]!;
			const member = frame.record[key];
			if (member === undefined || typeof member === 'function' || typeof member === 'symbol') continue;
			if (frame.comma) size += 1;
			frame.comma = true;
			addString(key);
			size += 1;
			if (size <= allowance) add(member);
		}
	}
	return size > allowance ? Infinity : size;
}

export function embeddedJsonFits(message: object, content: unknown, byteLimit: number): boolean {
	const fixed = jsonSize({ ...message, content: '' }, byteLimit);
	return fixed <= byteLimit && jsonSize(content, byteLimit - fixed, 'embedded') !== Infinity;
}

export class RuntimeStoredValueTooLargeError extends Error {
	readonly kind = 'runtime_stored_value_too_large';
	constructor() {
		super('The runtime record exceeds the storage allowance.');
		this.name = 'RuntimeStoredValueTooLargeError';
	}
}

export function assertRuntimeStoredValue(value: unknown): void {
	if (jsonSize(value, runtimeStoredValueByteLimit) === Infinity) throw new RuntimeStoredValueTooLargeError();
}

function storedStringFits(text: string): boolean {
	let bytes = 0;
	for (let index = 0; index < text.length && bytes <= runtimeStoredValueByteLimit; index++) {
		const unit = text.charCodeAt(index);
		const next = text.charCodeAt(index + 1);
		if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			bytes += 4;
			index++;
		} else {
			bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
		}
	}
	return bytes <= runtimeStoredValueByteLimit;
}

export function runtimeStoredJson(value: unknown): string {
	assertRuntimeStoredValue(value);
	const json = JSON.stringify(value);
	// The estimator accepts plain records. A future value with a custom JSON
	// representation still has to pass the final SQL binding limit.
	if (!storedStringFits(json)) throw new RuntimeStoredValueTooLargeError();
	return json;
}
