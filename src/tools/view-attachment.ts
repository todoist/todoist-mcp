import type { ContentBlock } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ToolNames } from '../utils/tool-names.js'

const MAX_FILE_SIZE = 10 * 1024 * 1024 // 10MB

const IMAGE_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/svg+xml',
])

const TEXT_MIME_TYPES = new Set([
    'text/plain',
    'text/csv',
    'text/html',
    'text/markdown',
    'application/json',
    'application/xml',
    'text/xml',
])

const EXTENSION_TO_MIME: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.pdf': 'application/pdf',
}

function getContentCategory(mimeType: string): 'image' | 'text' | 'binary' {
    if (IMAGE_MIME_TYPES.has(mimeType)) return 'image'
    if (TEXT_MIME_TYPES.has(mimeType) || mimeType.startsWith('text/')) return 'text'
    return 'binary'
}

function parseMimeType(contentType: string): string {
    // Strip charset and other parameters: "image/png; charset=utf-8" -> "image/png"
    const base = contentType.split(';')[0]
    return (base ?? contentType).trim().toLowerCase()
}

function getMimeTypeFromUrl(url: string): string | undefined {
    try {
        const pathname = new URL(url).pathname
        const lastDot = pathname.lastIndexOf('.')
        if (lastDot === -1) return undefined
        const ext = pathname.slice(lastDot).toLowerCase()
        return EXTENSION_TO_MIME[ext]
    } catch {
        return undefined
    }
}

function getFileNameFromUrl(url: string): string | undefined {
    try {
        const pathname = new URL(url).pathname
        const lastSlash = pathname.lastIndexOf('/')
        if (lastSlash === -1) return undefined
        const name = pathname.slice(lastSlash + 1)
        return name || undefined
    } catch {
        return undefined
    }
}

// The model names a comment, never a URL: text in a shared task or comment can steer the model,
// so the server reads the file URL from the comment itself, and the SDK fetches it only from
// Todoist's attachment hosts.
const ArgsSchema = {
    commentId: z.string().min(1).describe('The ID of the comment whose attached file to view.'),
}

const viewAttachment = {
    name: ToolNames.VIEW_ATTACHMENT,
    description:
        'View the file attached to a Todoist comment. Images are returned inline, text files as text, and other files such as PDFs as embedded resources.',
    parameters: ArgsSchema,
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
    },
    async execute({ commentId }, client) {
        const comment = await client.getComment(commentId)
        const fileUrl = comment.fileAttachment?.fileUrl
        if (!fileUrl) {
            throw new Error(`Comment ${commentId} has no file attachment to view.`)
        }

        const response = await client.viewAttachment(comment)

        const contentLength = response.headers['content-length']
        const headerFileSize = contentLength ? Number.parseInt(contentLength, 10) : undefined
        // Todoist stores uploads under a generic name, so the comment's attachment has the real one.
        const fileName = comment.fileAttachment?.fileName || getFileNameFromUrl(fileUrl)

        const rawContentType = response.headers['content-type']
        const headerMime = rawContentType ? parseMimeType(rawContentType) : undefined
        const attachmentType = comment.fileAttachment?.fileType
        const attachmentMime = attachmentType ? parseMimeType(attachmentType) : undefined
        const mimeType =
            [headerMime, attachmentMime].find(
                (mime) => mime && mime !== 'application/octet-stream',
            ) ??
            getMimeTypeFromUrl(fileUrl) ??
            headerMime ??
            'application/octet-stream'

        if (headerFileSize && headerFileSize > MAX_FILE_SIZE) {
            return {
                textContent: `Attachment "${fileName ?? fileUrl}" is too large to display inline (${(headerFileSize / 1024 / 1024).toFixed(1)}MB, limit is 10MB). File type: ${mimeType}`,
            }
        }

        const buffer = Buffer.from(await response.arrayBuffer())
        const fileSize = buffer.byteLength

        if (fileSize > MAX_FILE_SIZE) {
            return {
                textContent: `Attachment "${fileName ?? fileUrl}" is too large to display inline (${(fileSize / 1024 / 1024).toFixed(1)}MB, limit is 10MB). File type: ${mimeType}`,
            }
        }

        const category = getContentCategory(mimeType)
        const contentItems: ContentBlock[] = []

        if (category === 'image') {
            contentItems.push({
                type: 'image',
                data: buffer.toString('base64'),
                mimeType,
            })
        } else if (category === 'text') {
            contentItems.push({
                type: 'text',
                text: buffer.toString('utf-8'),
            })
        } else {
            contentItems.push({
                type: 'resource',
                resource: {
                    uri: fileUrl,
                    mimeType,
                    blob: buffer.toString('base64'),
                },
            })
        }

        const textContent = `Attachment: ${fileName ?? 'unknown'} (${mimeType}, ${(fileSize / 1024).toFixed(1)}KB)`

        return {
            textContent,
            contentItems,
        }
    },
} satisfies TodoistTool<typeof ArgsSchema>

export { viewAttachment }
