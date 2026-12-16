/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Raster image formats the chat's vision path can carry. The union is the same one
// `StagingSelectionItem`'s Image arm uses: pasted images, the vision helper, and the
// read_image tool all describe the image the same way, so a format added here has one
// place to say what it is rather than three lists that can drift.

export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export const IMAGE_MIME_TYPES: readonly ImageMimeType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/**
 * Largest file read_image will hand to a vision model.
 *
 * An image is base64-encoded on its way to the provider, so the request is about a
 * third larger than the file. Cap before encoding rather than letting a multi-hundred-
 * megabyte file freeze the renderer building a string for a request the provider will
 * reject. The error tells the caller to downscale; nothing is silently truncated.
 */
export const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024

const startsWith = (bytes: Uint8Array, signature: number[]): boolean => {
	if (bytes.length < signature.length) return false
	for (let i = 0; i < signature.length; i++) {
		if (bytes[i] !== signature[i]) return false
	}
	return true
}

/**
 * The format the bytes actually are, from their magic number.
 *
 * The extension is deliberately not consulted: a model's path can lie (`shot.png`
 * holding text), and the error for an unsupported file should say what the file is
 * rather than what it was named. The vision helper and native image path need a true
 * MIME type in the data URL, so the header is the authority.
 */
export const imageMimeTypeOfBytes = (bytes: Uint8Array): ImageMimeType | null => {
	if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
	if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
	if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return 'image/gif'
	if (bytes.length >= 12 && startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes.subarray(8), [0x57, 0x45, 0x42, 0x50])) return 'image/webp'
	return null
}
