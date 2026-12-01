import { readFile } from 'node:fs/promises';
import path from 'node:path';

const assetTypes = {
  cmaps: { bcmap: 'application/octet-stream' },
  standard_fonts: { pfb: 'application/octet-stream', ttf: 'font/ttf' },
  wasm: { wasm: 'application/wasm', js: 'text/javascript; charset=utf-8' },
};

export async function GET(_request, { params }) {
  const { group, name } = await params;
  const extension = name.split('.').at(-1);
  if (!Object.hasOwn(assetTypes, group) || !Object.hasOwn(assetTypes[group], extension)
    || !/^[\w-]+\.[a-z]+$/i.test(name)) return new Response(null, { status: 404 });

  try {
    const bytes = await readFile(path.join(process.cwd(), 'node_modules/pdfjs-dist', group, name));
    return new Response(bytes, {
      headers: {
        'Content-Type': assetTypes[group][extension],
        'Cache-Control': 'public, max-age=86400',
      },
    });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return new Response(null, { status: 404 });
  }
}
