const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const collections = require('./collections');

const MANIFEST = '.imageworks-archive.json';

function validName(name) {
  return typeof name === 'string' && name && name !== '.' && name !== '..' &&
    !/[\/\\\x00-\x1f\x7f]/.test(name) && Buffer.byteLength(name) <= 255;
}

async function inventory(root, directory = root) {
  const files = [];
  await inventoryInto(root, directory, files);
  return files;
}

async function inventoryInto(root, directory, files) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    const relative = path.relative(root, file);
    if (relative === MANIFEST) continue;
    if (!validName(entry.name)) throw new Error(`Unsupported archive filename: ${relative}`);
    if (entry.isDirectory()) {
      files.push([relative, null]);
      await inventoryInto(root, file, files);
    } else if (entry.isFile()) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      files.push([relative, hash.digest('hex')]);
    } else {
      throw new Error(`Gallery contains a link or special file: ${relative}`);
    }
  }
}

async function readManifest(directory) {
  const file = path.join(directory, MANIFEST);
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Invalid ImageWorks archive manifest.');
  const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
  if (manifest?.format !== 'imageworks-gallery' || manifest.version !== 1 ||
      !validName(manifest.name) || !Array.isArray(manifest.files)) {
    throw new Error('Invalid or unsupported ImageWorks archive manifest.');
  }
  return manifest;
}

async function verify(directory, manifest) {
  if (JSON.stringify(await inventory(directory)) !== JSON.stringify(manifest.files)) {
    throw new Error('ImageWorks archive contents failed verification.');
  }
}

async function sync(file) {
  const handle = await fs.open(file, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function archiveGallery({ galleryRoot, outbox, name, pack, extract, cleanupError }) {
  if (!validName(name)) throw new Error('Invalid gallery name.');
  const source = path.join(galleryRoot, name);
  if (!(await fs.lstat(source)).isDirectory()) throw new Error('Gallery not found.');
  try {
    await fs.lstat(path.join(source, MANIFEST));
    throw new Error(`The gallery already contains the reserved file ${MANIFEST}.`);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }

  const id = randomUUID();
  const label = Array.from(name.replace(/[<>:"|?*]/g, '_')).slice(0, 45).join('');
  const filename = `${label} - ${id}.zip`;
  const destination = path.join(outbox, filename);
  const work = await fs.mkdtemp(path.join(outbox, '.archiving-'));
  const zip = path.join(work, 'gallery.zip');
  const extracted = path.join(work, 'verify');
  const staged = path.join(path.dirname(galleryRoot), `.archived-gallery-${id}`);
  let published = false;
  let removed = false;
  try {
    const manifest = { format: 'imageworks-gallery', version: 1, name, files: await inventory(source) };
    await fs.writeFile(path.join(work, MANIFEST), JSON.stringify(manifest));
    if (manifest.files.length) await pack(zip, source, '.');
    await pack(zip, work, MANIFEST);
    await extract(zip, extracted);
    const recovered = await readManifest(extracted);
    if (JSON.stringify(recovered) !== JSON.stringify(manifest)) throw new Error('Archive manifest failed verification.');
    await verify(extracted, manifest);
    const { size } = await fs.stat(zip);
    await sync(zip);
    await fs.link(zip, destination);
    published = true;
    await sync(outbox);
    await fs.rename(source, staged);
    removed = true;
    return { name, filename, size };
  } finally {
    if (published && !removed) await fs.unlink(destination).catch(cleanupError);
    if (removed) await fs.rm(staged, { recursive: true }).catch(cleanupError);
    await fs.rm(work, { recursive: true, force: true }).catch(cleanupError);
  }
}

async function restoreGallery(directory, galleryRoot, trashRoot) {
  const manifest = await readManifest(directory);
  if (!manifest) return null;
  const destination = path.join(galleryRoot, manifest.name);
  await verify(directory, manifest);
  const id = await collections.readGalleryId(directory);
  if (id && (await collections.locations(galleryRoot, trashRoot)).has(id)) {
    throw new Error('A gallery with this identity already exists in Gallery or Trash.');
  }
  try { await fs.mkdir(destination); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('A gallery with this name already exists.');
    throw error;
  }
  try {
    await fs.unlink(path.join(directory, MANIFEST));
    await fs.rename(directory, destination);
  } catch (error) {
    await fs.rmdir(destination).catch(() => {});
    throw error;
  }
  return manifest.name;
}

module.exports = { archiveGallery, restoreGallery };
