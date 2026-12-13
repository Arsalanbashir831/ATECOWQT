// Cloudinary + QR helpers. Everything that touches Cloudinary goes through here
// so it can be stubbed in tests and rolled back when a database write fails.
const qrcode = require('qrcode');
const cloudinary = require('cloudinary').v2;

const baseUrl = () => (process.env.FRONTEND_URL || 'http://localhost:4200').replace(/\/+$/, '');
const buildViewUrl = (viewPath) => `${baseUrl()}${viewPath}`;

async function uploadQr(viewPath, folder, publicId) {
	const dataUri = await qrcode.toDataURL(buildViewUrl(viewPath), { margin: 1, width: 200 });
	const result = await cloudinary.uploader.upload(dataUri, { folder, public_id: publicId, overwrite: true });
	return { url: result.secure_url, assetId: `${folder}/${publicId}` };
}

// Upload a new photo (https URL or data URI) into a record's folder.
async function uploadImage(source, folder, publicId) {
	const result = await cloudinary.uploader.upload(source, { folder, public_id: publicId, overwrite: true, resource_type: 'image' });
	return { url: result.secure_url, assetId: `${folder}/${publicId}` };
}

// Copy an existing image into a new record's folder, so deleting one record never removes the other's image.
async function copyImage(sourceUrl, folder, publicId, { format } = {}) {
	const options = { folder, public_id: publicId, overwrite: true, resource_type: 'image' };
	if (format) options.format = format;
	const result = await cloudinary.uploader.upload(sourceUrl, options);
	return { url: result.secure_url, assetId: `${folder}/${publicId}` };
}

// Best-effort cleanup; never throws (used on rollback and by the purge script).
async function destroy(assetIds) {
	const ids = (assetIds || []).filter(Boolean);
	if (!ids.length) return;
	try {
		await cloudinary.api.delete_resources(ids, { resource_type: 'image' });
	} catch (err) {
		console.error('Cloudinary cleanup failed for', ids, err.message || err);
	}
}

async function destroyFolder(folder) {
	try {
		await cloudinary.api.delete_folder(folder);
	} catch (err) {
		console.error('Cloudinary folder cleanup failed for', folder, err.message || err);
	}
}

module.exports = { buildViewUrl, uploadQr, uploadImage, copyImage, destroy, destroyFolder };
