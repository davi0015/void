/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Source Code License, Version 1.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { imageMimeTypeOfBytes, MAX_IMAGE_FILE_BYTES } from '../../common/imageFileTypes.js'
import { ToolDefinitionCore, ToolCtx } from './toolTypes.js'

// Reading an image the user has on disk, without making them paste it into the chat.
//
// The tool's answer is a detailed description, not image bytes. Tool results are text
// in every provider/tool format this codebase uses, and carrying an image in one would
// need a separate multimodal path per provider. Describing the image with a
// vision-capable model — the thread's own when it supports vision, otherwise the
// configured Vision Helper — uses the same image pipeline the chat already has, and
// hands the agent text it can reason about alongside every other tool result.

export const readImageToolCore: ToolDefinitionCore<'read_image'> = {
	name: 'read_image',
	description: `Use this to read an image file — a screenshot, diagram, chart, or photo — and learn what it shows. Returns a detailed text description, so you can reason about the image without asking the user to paste or attach it. Supports PNG, JPEG, WebP and GIF files, up to ${Math.round(MAX_IMAGE_FILE_BYTES / (1024 * 1024))} MB. Pass \`question\` to focus the description on what you need to know (for example, "what error message is shown?" or "what is the button label?"). Use \`read_file\` for text files and SVG; use this only for raster images.`,
	params: {
		uri: { description: 'Path to the image file. Can be absolute or relative to the workspace root (e.g. `src/assets/logo.png`, `screenshots/error.png`).' },
		question: { description: 'Optional. What you want to know about the image. The description is focused on those details; omit for a general description.' },
	},
	// Reading an image cannot change the workspace and needs no permission prompt.
	approvalType: undefined,

	validateParams: (raw: RawToolParamsObj, ctx: ToolCtx) => {
		const uri = ctx.validateURI(raw.uri)
		const question = typeof raw.question === 'string' && raw.question.trim() ? raw.question.trim() : null
		return { uri, question }
	},

	callTool: async ({ uri, question }, ctx, threadId) => {
		const bytes = (await ctx.fileService.readFile(uri)).value.buffer
		if (bytes.length === 0) {
			throw new Error(`"${uri.fsPath}" is empty, so there is no image to read.`)
		}
		if (bytes.length > MAX_IMAGE_FILE_BYTES) {
			throw new Error(`"${uri.fsPath}" is ${Math.round(bytes.length / (1024 * 1024))} MB, larger than the ${Math.round(MAX_IMAGE_FILE_BYTES / (1024 * 1024))} MB limit for read_image. Ask the user to resize the image, or use a smaller version of it.`)
		}
		const mimeType = imageMimeTypeOfBytes(bytes)
		if (!mimeType) {
			throw new Error(`"${uri.fsPath}" is not a PNG, JPEG, WebP or GIF image. Use read_file for text files; if this is an image in another format, convert it first.`)
		}
		const fileName = uri.path.split('/').filter(Boolean).pop() ?? 'image'

		// Resolved at call time: chatThreadService imports the tool registry, so asking for
		// it in ToolsService's constructor would close the cycle. Same pattern as
		// search_history.
		const { IChatThreadService } = await import('../chatThreadService.js')
		const chatThreadService = ctx.instantiationService.invokeFunction(accessor => accessor.get(IChatThreadService))
		const description = await chatThreadService.describeImageForAgent({
			threadId, fileName, mimeType, bytes, question: question ?? undefined,
		})
		return { result: { description, fileName, mimeType } }
	},

	stringOfResult: (params, result) =>
		`Read image ${params.uri.fsPath} (${result.mimeType}).\n--- start description ---\n${result.description}\n--- end description ---`,

	title: { done: 'Read image', proposed: 'Read image', running: 'Reading image' },
}
