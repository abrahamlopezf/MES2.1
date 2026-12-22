export const getActiveShiftCode = (session?: { shift_code?: unknown } | null): string | null => {
  const code = typeof session?.shift_code === 'string' ? session.shift_code.trim() : '';
  return code || null;
};
