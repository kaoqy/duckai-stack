import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Command } from 'cmdk';
import { CornerDownLeft, Image as ImageIcon, KeyRound, Search } from 'lucide-react';
import { api, type AdminKey, type ImageAsset } from '@/lib/api';
import { NAV_ITEMS } from '@/lib/nav';

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [keys, setKeys] = useState<AdminKey[] | null>(null);
  const [images, setImages] = useState<ImageAsset[] | null>(null);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    let alive = true;
    setKeys(null);
    setImages(null);
    api
      .keys()
      .then((r) => alive && setKeys(r.items))
      .catch(() => alive && setKeys([]));
    api
      .images({ limit: 200 })
      .then((r) => alive && setImages(r.items))
      .catch(() => alive && setImages([]));
    return () => {
      alive = false;
    };
  }, [open]);

  const go = (path: string) => {
    onOpenChange(false);
    navigate(path);
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[75] bg-black/70 backdrop-blur-[3px] data-[state=open]:animate-fade-in" />
        <DialogPrimitive.Content
          className="fixed left-1/2 top-[10vh] z-[76] w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 overflow-hidden rounded-2xl border border-line bg-surface shadow-pop focus:outline-none data-[state=open]:animate-scale-in"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            document.getElementById('cmdk-input')?.focus();
          }}
        >
          <Command label="命令面板" loop className="flex max-h-[min(540px,72vh)] flex-col">
            <div className="flex items-center gap-2.5 border-b border-line px-4">
              <Search className="h-4 w-4 shrink-0 text-faint" aria-hidden />
              <Command.Input
                id="cmdk-input"
                value={query}
                onValueChange={setQuery}
                placeholder="搜索页面、密钥、图片提示词…"
                className="h-12 w-full bg-transparent text-[13.5px] text-fg outline-none placeholder:text-faint"
              />
              <kbd className="kbd shrink-0">ESC</kbd>
            </div>
            <Command.List className="min-h-0 flex-1 overflow-y-auto p-2">
              <Command.Empty className="px-3 py-10 text-center text-[13px] text-muted">
                没有匹配结果
              </Command.Empty>

              <Command.Group heading="页面">
                {NAV_ITEMS.map((item) => (
                  <Command.Item
                    key={item.to}
                    value={`页面 ${item.label} ${item.to}`}
                    onSelect={() => go(item.to)}
                    className="cmdk-item"
                  >
                    <item.icon className="h-4 w-4 shrink-0 text-faint" aria-hidden />
                    <span className="text-fg">{item.label}</span>
                    <span className="ml-auto font-mono text-[11px] text-faint">{item.to}</span>
                  </Command.Item>
                ))}
              </Command.Group>

              <Command.Group heading="密钥">
                {keys === null ? (
                  <div className="px-2.5 py-2 text-[12px] text-faint">读取中…</div>
                ) : keys.length === 0 ? (
                  <div className="px-2.5 py-2 text-[12px] text-faint">暂无密钥</div>
                ) : (
                  keys.slice(0, 40).map((k) => (
                    <Command.Item
                      key={k.id}
                      value={`密钥 ${k.name} ${k.prefix}`}
                      onSelect={() => go(`/keys?q=${encodeURIComponent(k.name)}`)}
                      className="cmdk-item"
                    >
                      <KeyRound className="h-4 w-4 shrink-0 text-faint" aria-hidden />
                      <span className="truncate text-fg">{k.name}</span>
                      <span className="mono ml-auto shrink-0 text-[11px] text-faint">{k.prefix}…</span>
                    </Command.Item>
                  ))
                )}
              </Command.Group>

              <Command.Group heading="图片提示词">
                {images === null ? (
                  <div className="px-2.5 py-2 text-[12px] text-faint">读取中…</div>
                ) : images.length === 0 ? (
                  <div className="px-2.5 py-2 text-[12px] text-faint">暂无图片</div>
                ) : (
                  images.slice(0, 60).map((img) => (
                    <Command.Item
                      key={img.id}
                      value={`图片 ${img.prompt} ${img.model}`}
                      onSelect={() => go(`/gallery?image=${encodeURIComponent(img.id)}`)}
                      className="cmdk-item"
                    >
                      <ImageIcon className="h-4 w-4 shrink-0 text-faint" aria-hidden />
                      <span className="truncate text-fg">{img.prompt || '（无提示词）'}</span>
                      <span className="ml-auto shrink-0 text-[11px] text-faint">{img.model}</span>
                    </Command.Item>
                  ))
                )}
              </Command.Group>
            </Command.List>
            <div className="flex items-center gap-4 border-t border-line px-4 py-2.5 text-[11px] text-faint">
              <span className="flex items-center gap-1.5">
                <kbd className="kbd">↑</kbd>
                <kbd className="kbd">↓</kbd>
                选择
              </span>
              <span className="flex items-center gap-1.5">
                <CornerDownLeft className="h-3 w-3" aria-hidden />
                打开
              </span>
              <span className="ml-auto hidden sm:inline">⌘K 随时呼出</span>
            </div>
          </Command>
          <DialogPrimitive.Title className="sr-only">命令面板</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            跳转页面、搜索密钥或图片提示词
          </DialogPrimitive.Description>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

