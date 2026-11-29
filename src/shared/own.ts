// A key from a template or a caller never reaches Object.prototype's members (constructor, __proto__)
export const own = <T>(table: { readonly [key: string]: T }, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined
