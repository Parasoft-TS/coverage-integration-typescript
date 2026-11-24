declare module 'properties' {
  const properties: {
    parse(text: string, options: { sections: boolean; namespaces: boolean; variables: boolean }): Record<string, unknown>;
  };
  export default properties;
}