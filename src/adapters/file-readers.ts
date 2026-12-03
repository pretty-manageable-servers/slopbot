import sharp from 'sharp';

export interface FileContents { text: string; images: { url: string; label: string }[] }
export interface FileReader { accepts(name: string, mime: string): boolean; read(data: Uint8Array): Promise<FileContents> }
export class FileReaders {
  private readers: FileReader[] = [];
  register(reader: FileReader): this { this.readers.unshift(reader); return this; }
  async read(name: string, mime: string, data: Uint8Array): Promise<FileContents> {
    const reader = this.readers.find(reader => reader.accepts(name, mime));
    if (!reader) throw new Error('Unsupported file format. Use PNG, JPEG, WebP, GIF, AVIF or TIFF.');
    return reader.read(data);
  }
}
export function defaultFileReaders(): FileReaders {
  return new FileReaders()
    .register({ accepts: (name, mime) => /^image\/(png|jpeg|webp|gif|avif|tiff)$/.test(mime) || /\.(png|jpe?g|webp|gif|avif|tiff?)$/i.test(name), read: async data => {
      const options = { limitInputPixels: 16_000_000 };
      const metadata = await sharp(data, options).metadata();
      const pages = metadata.pages ?? 1;
      const indices = [...new Set(Array.from({ length: Math.min(5, pages) }, (_, i) => Math.round(i * (pages - 1) / Math.max(1, Math.min(5, pages) - 1))))];
      const images = [];
      for (const page of indices) {
        const frame = await sharp(data, { ...options, page, pages: 1 }).resize(768, 768, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toBuffer();
        const time = (metadata.delay ?? []).slice(0, page).reduce((a, b) => a + b, 0);
        images.push({ url: `data:image/jpeg;base64,${frame.toString('base64')}`, label: `Frame ${page + 1}/${pages}, ${time} ms` });
      }
      return { text: pages > 1 ? `Animation: ${pages} frames; ${images.length} sampled in order. Unsampled motion may be missed.` : 'Still image.', images };
    } });
}
