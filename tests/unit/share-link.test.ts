import { describe, it, expect } from 'vitest';
import {
	encodeAddressCode,
	decodeAddressCode,
	addressShareUrl,
} from '../../src/lib/utils/share-link';
import type { AddressInput } from '../../src/lib/types/dashboard';

const address: AddressInput = {
	region: 'oem',
	city: 'м. Одеса',
	street: 'вул. Педагогічна',
	building: '21/1',
};

describe('share link codec', () => {
	it('round-trips an address', () => {
		expect(decodeAddressCode(encodeAddressCode(address))).toEqual(address);
	});

	it('round-trips an address with a label', () => {
		const labelled = { ...address, label: 'Дім 🏠' };
		expect(decodeAddressCode(encodeAddressCode(labelled))).toEqual(labelled);
	});

	it('drops a blank label', () => {
		expect(decodeAddressCode(encodeAddressCode({ ...address, label: '  ' }))).toEqual(address);
	});

	it('produces a url-safe code much shorter than query params', () => {
		const code = encodeAddressCode(address);
		expect(code).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(code.length).toBeLessThan(80);
	});

	it('builds the share url', () => {
		expect(addressShareUrl('https://example.com', address)).toBe(
			`https://example.com/a/${encodeAddressCode(address)}`
		);
	});

	const encodeRaw = (text: string) => Buffer.from(text, 'utf-8').toString('base64url');

	it.each([
		['empty', ''],
		['non-base64 chars', 'abc+/='],
		['invalid utf-8', Buffer.from([0xff, 0xfe, 0xfd]).toString('base64url')],
		['too few fields', encodeRaw('oem\x1fм. Одеса\x1fвул. Педагогічна')],
		['too many fields', encodeRaw('oem\x1fa\x1fb\x1fc\x1fd\x1fe')],
		['unknown region', encodeRaw('xxx\x1fм. Одеса\x1fвул. Педагогічна\x1f21/1')],
		['empty building', encodeRaw('oem\x1fм. Одеса\x1fвул. Педагогічна\x1f')],
	])('rejects %s', (_name, code) => {
		expect(decodeAddressCode(code)).toBeNull();
	});
});
