/**
 * Read-only share links for a single address
 *
 * The address itself is the link: its fields are joined, UTF-8 encoded and
 * base64url'd into one path segment (`/a/<code>`), so nothing is stored on
 * the server. Base64 keeps Cyrillic at ~1.3 chars per byte instead of the
 * 6 chars per letter that percent-encoding costs.
 */

import { REGION_CODES, type RegionCode } from '$lib/constants/regions';
import type { AddressInput } from '$lib/types/dashboard';

/** ASCII unit separator: never appears in DTEK names or user labels */
const SEPARATOR = '\x1f';

function toBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(code: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]+$/.test(code)) return null;
	try {
		const binary = atob(code.replace(/-/g, '+').replace(/_/g, '/'));
		return Uint8Array.from(binary, (char) => char.charCodeAt(0));
	} catch {
		return null;
	}
}

/** Encode an address into the `<code>` of a `/a/<code>` link */
export function encodeAddressCode(address: AddressInput): string {
	const fields = [address.region, address.city, address.street, address.building];
	const label = address.label?.trim();
	if (label) fields.push(label);
	return toBase64Url(new TextEncoder().encode(fields.join(SEPARATOR)));
}

/** Decode a `/a/<code>` link back into an address, or null if it is not a valid one */
export function decodeAddressCode(code: string): AddressInput | null {
	const bytes = fromBase64Url(code);
	if (!bytes) return null;

	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return null;
	}

	const fields = text.split(SEPARATOR);
	if (fields.length < 4 || fields.length > 5) return null;

	const [region, city, street, building, label] = fields;
	if (!REGION_CODES.includes(region as RegionCode)) return null;
	if (!city || !street || !building) return null;

	return {
		region: region as RegionCode,
		city,
		street,
		building,
		...(label ? { label } : {}),
	};
}

/** Absolute share URL for an address */
export function addressShareUrl(origin: string, address: AddressInput): string {
	return `${origin}/a/${encodeAddressCode(address)}`;
}
