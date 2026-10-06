export interface NativeResult { json: string; bytes: ArrayBuffer; }
export const bind: (id: string, node: Object, callback: (event: string) => void) => void;
export const unbind: (id: string) => void;
export const request: (id: string, json: string, bytes?: ArrayBuffer) => Promise<NativeResult>;

export const camera: (json: string, rgba?: ArrayBuffer) => Promise<NativeResult>;
export const reconstruct: (json: string, rgb?: ArrayBuffer) => Promise<NativeResult>;

/** Same-source AREngine camera: preview + analysis frames + local reconstruction feed. */
export const arCamera: (json: string, contextOrCallback?: Object) => Promise<NativeResult>;

/** Analysis frame delivered by the AR camera loop (NV21, tight stride). */
export interface ARAnalysisFrame { bytes: ArrayBuffer; width: number; height: number; rotation: number; timestampNs: number; sourceJson?: string; }
