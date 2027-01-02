declare const i_1: typeof i;
export = i_1;
declare namespace i_1 {
  const _default: typeof i;
  export default _default;
}
declare function i(
  o: any,
  {
    instancePath,
    parentData,
    parentDataProperty,
    rootData,
  }?: {
    instancePath?: string | undefined;
    rootData?: any;
  },
): boolean;
