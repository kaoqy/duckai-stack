import clsx, { type ClassValue } from 'clsx';

/** 合并 className，falsy 自动忽略。 */
export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}
