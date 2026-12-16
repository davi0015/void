/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import assert from 'assert';
import { imageMimeTypeOfBytes } from '../imageFileTypes.js';

// What read_image can hand to a vision model, decided from the bytes it read rather
// than from the file name the model passed. A wrong MIME type reaches the provider as
// an invalid data URL; a text file accepted as an image reaches it as a broken one.

const bytesOf = (...values: number[]) => Uint8Array.from(values)

suite('ImageFileTypes', () => {

	test('the four supported raster formats are recognised by their magic number', () => {
		assert.strictEqual(imageMimeTypeOfBytes(bytesOf(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0)), 'image/png');
		assert.strictEqual(imageMimeTypeOfBytes(bytesOf(0xff, 0xd8, 0xff, 0xe0, 0, 0)), 'image/jpeg');
		// Both GIF87a and GIF89a are valid GIF headers.
		assert.strictEqual(imageMimeTypeOfBytes(bytesOf(0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0, 0)), 'image/gif');
		assert.strictEqual(imageMimeTypeOfBytes(bytesOf(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0)), 'image/gif');
		// RIFF....WEBP: the size field between the two markers is not part of the test.
		assert.strictEqual(imageMimeTypeOfBytes(bytesOf(0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50)), 'image/webp');
	});

	test('anything else is refused, including text and truncated headers', () => {
		assert.strictEqual(imageMimeTypeOfBytes(new Uint8Array()), null);
		assert.strictEqual(imageMimeTypeOfBytes(new TextEncoder().encode('not an image')), null);
		assert.strictEqual(imageMimeTypeOfBytes(bytesOf(0x89, 0x50, 0x4e)), null, 'a truncated PNG header was accepted');
		assert.strictEqual(imageMimeTypeOfBytes(bytesOf(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42)), null, 'a truncated WebP marker was accepted');
	});
})
