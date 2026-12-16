/**
 * Read-only page for one address shared by link (`/a/<code>`)
 *
 * The address is decoded from the URL itself; nothing is stored on the server.
 */

import { error } from '@sveltejs/kit';
import { decodeAddressCode } from '$lib/utils/share-link';
import { UI_TEXT } from '$lib/constants/ui-text';
import type { PageLoad } from './$types';

export const load: PageLoad = ({ params }) => {
	const address = decodeAddressCode(params.code);
	if (!address) error(404, UI_TEXT.sharedAddressInvalid);
	return { code: params.code, address };
};
