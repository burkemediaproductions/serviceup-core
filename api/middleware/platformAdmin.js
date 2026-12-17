import dotenv from 'dotenv';

dotenv.config();

const PLATFORM_ADMINS = new Set(
  String(process.env.SERVICEUP_PLATFORM_ADMINS || '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean),
);

export function isPlatformAdmin(user) {
  return PLATFORM_ADMINS.has(String(user?.email || "").toLowerCase());
}
export default function platformAdmin(req, res, next) {
  if (!isPlatformAdmin(req.user)) {
    return res.status(403).json({ error: 'Platform administrator access required' });
  }
  return next();
}
