import type { Attachment, Message } from './domain.js';
import type { FileFetcher } from './files.js';
import { isImageAttachment, type ImageSource } from './model-images.js';
import type { ObjectStorageProvider } from './object-storage.js';
import { PRIVATE_CHANNEL_PREFIX } from './private-chat.js';
import { ToolError } from './tools.js';
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_SCHEME, chatImageKey } from './web-chat-images.js';
import type { AttachmentBytes } from './sandbox-workspace.js';

/**
 * The bytes of one attachment of a stored message, for ~/attachments.
 * Web chat images come from storage. Discord images get a fresh link first, because a stored CDN link may have expired.
 * Other files go through the file fetcher (web chat files and Discord links, 10 MiB).
 */
export function attachmentBytes(deps: { storage: Pick<ObjectStorageProvider, 'get'>; images: ImageSource; files: FileFetcher }): AttachmentBytes {
  return async (message: Message, attachment: Attachment) => {
    if (attachment.url.startsWith(CHAT_IMAGE_SCHEME)) {
      if (!message.channel.startsWith(PRIVATE_CHANNEL_PREFIX)) throw new ToolError('Image not found');
      const chat = message.channel.slice(PRIVATE_CHANNEL_PREFIX.length);
      return deps.storage.get(chatImageKey(message.server, chat, attachment.url.slice(CHAT_IMAGE_SCHEME.length)), CHAT_IMAGE_MAX_BYTES);
    }
    if (isImageAttachment(attachment)) {
      const fresh = await deps.images.link(message, attachment);
      return deps.files.fetch(fresh ? { ...attachment, url: fresh } : attachment);
    }
    return deps.files.fetch(attachment);
  };
}
