const fs = require('fs-extra');

const PUBLIC_BUCKET = 'screenshots';
const PRIVATE_BUCKET = 'screenshots-private'; // scans behind a login. vuxi-frontend turns its addresses into links that expire

function createImageStore(supabase, supabaseUrl) {
  const { origin } = new URL(supabaseUrl);
  const privatePrefix = `${origin}/storage/v1/object/authenticated/${PRIVATE_BUCKET}/`;

  // The path of a private image if it belongs to this capture. Addresses come from the client, so nothing else is fetched.
  function privatePath(url, captureJobId) {
    if (typeof url !== 'string' || !url.startsWith(privatePrefix)) return null;
    const [folder, name, ...rest] = decodeURIComponent(url.slice(privatePrefix.length)).split('/');
    return folder === `job_${captureJobId}` && name && !rest.length ? `${folder}/${name}` : null;
  }

  return {
    privatePath,

    async ensurePrivateBucket() {
      const { data } = await supabase.storage.getBucket(PRIVATE_BUCKET);
      if (data?.public) throw new Error(`The storage bucket ${PRIVATE_BUCKET} must not be public`);
      if (data) return;
      const { error } = await supabase.storage.createBucket(PRIVATE_BUCKET, { public: false });
      if (error) throw new Error(`Private storage is not available: ${error.message}`);
    },

    async hasPrivateImages(captureJobId) {
      const { data, error } = await supabase.storage.from(PRIVATE_BUCKET).list(`job_${captureJobId}`, { limit: 1 });
      // Without the bucket there has never been a private scan
      if (error && !/not found/i.test(error.message)) throw error;
      return Boolean(data?.length);
    },

    /** Returns the image's address. A private one can't be opened as it is. */
    async upload(path, body, contentType, isPrivate) {
      const bucket = supabase.storage.from(isPrivate ? PRIVATE_BUCKET : PUBLIC_BUCKET);
      const { error } = await bucket.upload(path, body, { contentType, upsert: true });
      if (error) throw error;
      return isPrivate ? privatePrefix + encodeURI(path) : bucket.getPublicUrl(path).data.publicUrl;
    },

    async downloadPrivate(path, destination) {
      const { data, error } = await supabase.storage.from(PRIVATE_BUCKET).download(path);
      if (error) throw error;
      await fs.writeFile(destination, Buffer.from(await data.arrayBuffer()));
    },
  };
}

module.exports = { createImageStore };
