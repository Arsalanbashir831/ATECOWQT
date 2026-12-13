// Photos for new records: a local file or an https URL, validated before anything is uploaded.
const fs = require('fs');
const path = require('path');
const { ValidationError } = require('../services/errors');

const MAX_BYTES = 5 * 1024 * 1024; // same limit as the web upload form

// Identify the format from the file's own bytes; the extension is not trusted.
function sniff(buf) {
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
	if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
	if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
	if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
	return null;
}

// Returns { kind, ... } describing the validated image, or null when none was given.
// Reading a local file is limited to real images (by content) of at most 5 MB, optionally inside ATECO_MCP_IMAGE_DIR.
function inspectImage({ imageUrl, imagePath } = {}) {
	if (imageUrl && imagePath) throw new ValidationError('Give either image_url or image_path, not both');
	if (imageUrl) {
		let url;
		try { url = new URL(imageUrl); } catch (err) { throw new ValidationError('image_url is not a valid URL'); }
		if (url.protocol !== 'https:') throw new ValidationError('image_url must be an https:// link');
		if (url.username || url.password) throw new ValidationError('image_url must not contain credentials');
		return { kind: 'url', source: url.toString(), description: `image from ${url.host}` };
	}
	if (imagePath) {
		if (!path.isAbsolute(imagePath)) throw new ValidationError('image_path must be an absolute path');
		let real;
		try { real = fs.realpathSync(imagePath); } catch (err) { throw new ValidationError(`image_path not found: ${imagePath}`); }
		const allowedDir = process.env.ATECO_MCP_IMAGE_DIR;
		if (allowedDir) {
			let root;
			try { root = fs.realpathSync(allowedDir); } catch (err) { throw new ValidationError('ATECO_MCP_IMAGE_DIR points to a folder that does not exist; fix it in .env'); }
			if (real !== root && !real.startsWith(root + path.sep)) throw new ValidationError(`image_path must be inside ${allowedDir}`);
		}
		const stat = fs.statSync(real);
		if (!stat.isFile()) throw new ValidationError('image_path must be a file');
		if (stat.size > MAX_BYTES) throw new ValidationError(`The image is ${(stat.size / 1048576).toFixed(1)} MB; the limit is 5 MB`);
		const head = Buffer.alloc(12);
		const fd = fs.openSync(real, 'r');
		try { fs.readSync(fd, head, 0, 12, 0); } finally { fs.closeSync(fd); }
		const type = sniff(head);
		if (!type) throw new ValidationError('image_path is not a JPEG, PNG, WebP or GIF image');
		return { kind: 'file', source: real, type, bytes: stat.size, description: `${type}, ${(stat.size / 1024).toFixed(0)} KB, ${path.basename(real)}` };
	}
	return null;
}

// What gets handed to Cloudinary: the URL itself, or the file as a data URI.
function uploadSource(image) {
	if (image.kind === 'url') return image.source;
	return `data:${image.type};base64,${fs.readFileSync(image.source).toString('base64')}`;
}

module.exports = { inspectImage, uploadSource, sniff, MAX_BYTES };
