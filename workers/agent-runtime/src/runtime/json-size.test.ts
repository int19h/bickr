import { describe, expect, it } from 'vitest';
import { embeddedJsonFits, jsonSize, runtimeStoredJson, runtimeStoredValueByteLimit, RuntimeStoredValueTooLargeError } from './json-size';

describe('bounded JSON measurement', () => {
	it('counts matching bytes in raw and embedded JSON and matching UTF-16 units', () => {
		const value = {
			'quoted " key': 'line\t\n\r\f\b\u0000\\é𐐀中\uD800',
			arr: [true, null, Infinity, -0, 1e21, undefined, { missing: undefined, kept: false }],
		};
		const serialized = JSON.stringify(value);
		const encode = (text: string) => new TextEncoder().encode(text).byteLength;
		expect(jsonSize(value)).toBe(encode(serialized));
		expect(jsonSize(value, Infinity, 'units')).toBe(serialized.length);
		expect(jsonSize(value, Infinity, 'embedded')).toBe(encode(JSON.stringify(serialized)) - 2);
		const message = { role: 'tool', tool_call_id: 'read "result"', content: serialized };
		const size = encode(JSON.stringify(message));
		expect(embeddedJsonFits(message, value, size)).toBe(true);
		expect(embeddedJsonFits(message, value, size - 1)).toBe(false);
	});

	it('makes the final writer count UTF-8 after a custom JSON conversion', () => {
		const text = '界'.repeat((runtimeStoredValueByteLimit - 6) / 3) + '𐐀';
		const value = { toJSON: () => text };
		expect(new TextEncoder().encode(runtimeStoredJson(value)).byteLength).toBe(runtimeStoredValueByteLimit);
		expect(() => runtimeStoredJson({ toJSON: () => text + 'a' })).toThrow(RuntimeStoredValueTooLargeError);
	});

	it('stops inside a large field without visiting fields after the allowance', () => {
		const value = { body: '\u0001'.repeat(100_000), get later(): never { throw new Error('Measured after the allowance'); } };
		expect(jsonSize(value, 24)).toBe(Infinity);
		expect(jsonSize(value, 24, 'units')).toBe(Infinity);
		expect(jsonSize(value, 24, 'embedded')).toBe(Infinity);
	});
});
