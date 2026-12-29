export const waitFile = (folder: string, name: string, interval: number) =>
  `while ! test -e "${folder}/${name}"; do test -d "${folder}" || exit 1; sleep ${interval}; done`;
