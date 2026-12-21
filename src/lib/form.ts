export const fstr = (fd: FormData, k: string) => {
  const s = String(fd.get(k) ?? "").trim();
  return s ? s : null;
};
export const fnum = (fd: FormData, k: string, d: number) => {
  const n = Number(fd.get(k));
  return Number.isFinite(n) && String(fd.get(k) ?? "") !== "" ? n : d;
};
export const flines = (fd: FormData, k: string) => String(fd.get(k) ?? "").split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
export const fuuid = (fd: FormData, k: string) => {
  const v = fstr(fd, k);
  if (!v || !/^[0-9a-f-]{36}$/i.test(v)) throw new Error(`Missing or invalid ${k.replace(/_/g, " ")}`);
  return v;
};
