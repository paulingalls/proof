export const waitFile = (folder: string, name: string, interval: number) =>
  `while ! test -e "${folder}/${name}"; do sleep ${interval}; done`;
