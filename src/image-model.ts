export type ImageRuntime = 'docker' | 'podman' | 'containerd';
export type ImageEngine = { runtime: ImageRuntime; namespace?: string };
export type RegistryProxy = { httpProxy: string; httpsProxy: string; noProxy: string };
export type ImageTransfer = { reference: string; transport: 'runtime' | 'registry' };

export type LocalImage = {
  reference: string | null;
  repository: string;
  tag: string;
  id: string;
  digest: string;
  size: string;
};

export const emptyRegistryProxy: RegistryProxy = {httpProxy:'', httpsProxy:'', noProxy:''};

export function filterImages(rows: LocalImage[], query: string): LocalImage[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.filter(image => {
    const searchable = [image.reference, image.repository, image.tag, image.id, image.digest].join(' ').toLowerCase();
    return words.every(word => searchable.includes(word));
  });
}

export function readRegistryProxy(storage: Pick<Storage,'getItem'>): RegistryProxy {
  try {
    const value = JSON.parse(storage.getItem('opspier.image-proxy.v1') ?? '{}');
    return {
      httpProxy: typeof value.httpProxy === 'string' ? value.httpProxy : '',
      httpsProxy: typeof value.httpsProxy === 'string' ? value.httpsProxy : '',
      noProxy: typeof value.noProxy === 'string' ? value.noProxy : '',
    };
  } catch {
    return emptyRegistryProxy;
  }
}
