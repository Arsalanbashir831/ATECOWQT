// Real MongoDB (in memory) + stubbed Cloudinary, shared by the service and route tests.
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const media = require('../../services/media');

const calls = { uploads: [], copies: [], images: [], destroyed: [] };
let server;

async function start() {
	server = await MongoMemoryServer.create();
	await mongoose.connect(server.getUri('ateco_test'));
	for (const name of mongoose.modelNames()) await mongoose.model(name).init(); // build unique indexes
}

async function stop() {
	await mongoose.disconnect();
	if (server) await server.stop();
}

async function reset() {
	for (const name of mongoose.modelNames()) await mongoose.model(name).deleteMany({});
	calls.uploads.length = calls.copies.length = calls.images.length = calls.destroyed.length = 0;
}

media.uploadQr = async (viewPath, folder, publicId) => {
	calls.uploads.push({ viewPath, folder, publicId });
	return { url: `https://cdn.test/${folder}/${publicId}.png`, assetId: `${folder}/${publicId}` };
};
media.uploadImage = async (source, folder, publicId) => {
	calls.images.push({ source: String(source).slice(0, 40), folder, publicId });
	return { url: `https://cdn.test/${folder}/${publicId}.jpg`, assetId: `${folder}/${publicId}` };
};
media.copyImage = async (sourceUrl, folder, publicId) => {
	calls.copies.push({ sourceUrl, folder, publicId });
	return { url: `https://cdn.test/${folder}/${publicId}.jpg`, assetId: `${folder}/${publicId}` };
};
media.destroy = async (ids) => { calls.destroyed.push(...(ids || [])); };
media.destroyFolder = async () => {};

const supervisor = { actor: { userId: 'sup1', name: 'Sam Supervisor', role: 'supervisor' }, via: 'web' };

module.exports = { start, stop, reset, calls, supervisor };
