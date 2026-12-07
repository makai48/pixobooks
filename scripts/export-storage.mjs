// Export every Supabase Storage object to a local folder.
//
// Usage (PowerShell):
//   $env:SUPABASE_URL="https://<ref>.supabase.co"
//   $env:SUPABASE_SERVICE_ROLE_KEY="<service_role key>"   # never commit it
//   node scripts/export-storage.mjs ./storage-export
//
// The service role is required because private buckets are not readable with
// the anon key. Output mirrors the bucket layout, so a restore can upload each
// file to the same path:
//   storage-export/<bucket>/<path inside bucket>
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createClient } from "@supabase/supabase-js";

const PAGE = 1000;
const outDir = process.argv[2] || "storage-export";
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !key) {
  console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, then retry.");
  process.exit(1);
}

const supabase = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
});

/** Supabase lists storage in folders: a folder entry has no id. */
async function listPage(bucket, prefix, offset) {
  const { data, error } = await supabase.storage
    .from(bucket)
    .list(prefix, { limit: PAGE, offset });
  if (error) throw error;
  return data || [];
}

async function walk(bucket, prefix = "") {
  let saved = 0;
  for (let offset = 0; ; offset += PAGE) {
    const page = await listPage(bucket, prefix, offset);
    for (const entry of page) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) {
        saved += await walk(bucket, path); // folder
        continue;
      }
      const { data, error } = await supabase.storage.from(bucket).download(path);
      if (error) {
        console.error(`skip ${bucket}/${path}: ${error.message}`);
        continue;
      }
      const target = join(outDir, bucket, ...path.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(await data.arrayBuffer()));
      saved += 1;
    }
    if (page.length < PAGE) break;
  }
  return saved;
}

const { data: buckets, error } = await supabase.storage.listBuckets();
if (error) throw error;

let total = 0;
for (const bucket of buckets || []) {
  console.log(`bucket ${bucket.name}${bucket.public ? " (public)" : " (private)"}`);
  total += await walk(bucket.name);
}
console.log(`done: ${total} objects -> ${outDir}`);
