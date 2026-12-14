// An operator can keep the stored base character while every pose is generated again.
// The poses are always built from the base key, so keeping it only means not overwriting it.
export const keptBaseMarkerKey = (baseKey: string) => baseKey.replace(/\.png$/, '.keep.json');
export const unusedBaseKey = (baseKey: string) => baseKey.replace(/\.png$/, '.unused.png');
export const candidateBaseKey = (baseKey: string) => baseKey.replace(/\.png$/, '.candidate.png');
export const previousBaseKey = (baseKey: string) => baseKey.replace(/\.png$/, '.previous.png');
/** The files above sit beside the base. They are not review images. */
export const isBaseHelperKey = (key: string) => /\/base-character\.(keep\.json|unused\.png|candidate\.png|previous\.png)$/i.test(key);
