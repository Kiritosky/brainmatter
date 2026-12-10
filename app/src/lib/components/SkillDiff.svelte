<script lang="ts">
  import { t } from '#lib/i18n.ts';
  import { Check } from '@lucide/svelte';
  import type { SkillInfo, SkillVersion } from '#lib/api.ts';
  import { hunks, lineDiff } from '#lib/linediff.ts';

  /** What the skill is now, against the last version the user reviewed. */
  let { now, approved, onapprove }: { now: SkillInfo; approved: SkillVersion; onapprove: () => void } = $props();

  const rows = $derived(hunks(lineDiff(approved.body, now.body)));
  const descriptionChanged = $derived(now.description !== approved.description);
  const files = $derived.by(() => {
    const before = new Map(approved.files.map((f) => [f.filename, f.blob_id]));
    const after = new Map(now.files.map((f) => [f.filename, f.blob_id]));
    return [
      ...[...after].filter(([p]) => !before.has(p)).map(([p]) => ({ op: '+', path: p })),
      ...[...before].filter(([p]) => !after.has(p)).map(([p]) => ({ op: '-', path: p })),
      ...[...after].filter(([p, b]) => before.has(p) && before.get(p) !== b).map(([p]) => ({ op: '~', path: p })),
    ];
  });
  const mark = { '+': 'text-ok', '-': 'text-danger', '~': 'text-warn', ' ': 'text-faint', '…': 'text-faint' } as const;
  const tone = { '+': 'bg-ok/10 text-ok', '-': 'bg-danger/10 text-danger', ' ': 'text-muted' } as const;
</script>

<section class="mb-5 overflow-hidden rounded-xl border border-ai/30 bg-ai/5" aria-label={t('Änderungen seit der geprüften Fassung', 'Changes since the reviewed version')}>
  <div class="flex items-center gap-2 border-b border-ai/20 px-3 py-2">
    <h3 class="flex-1 text-xs font-semibold tracking-wide text-ai">{t('Änderungen seit der geprüften Fassung', 'Changes since the reviewed version')}</h3>
    <button class="chip gap-1 !border-ai/30 !bg-ai/10 !text-ai transition-colors hover:!bg-ai/20" onclick={onapprove}>
      <Check size={12} /> {t('Übernehmen', 'Approve')}
    </button>
  </div>

  <div class="flex flex-col gap-3 px-3 py-2.5 text-xs">
    {#if descriptionChanged}
      <div>
        <div class="mb-1 font-medium text-muted">{t('Beschreibung', 'Description')}</div>
        <div class="rounded-md bg-danger/10 px-2 py-1 text-danger">{approved.description}</div>
        <div class="mt-0.5 rounded-md bg-ok/10 px-2 py-1 text-ok">{now.description}</div>
      </div>
    {/if}

    {#if rows.length}
      <div>
        <div class="mb-1 font-medium text-muted">{t('Text', 'Text')}</div>
        <div class="overflow-x-auto rounded-md border border-line-soft bg-panel py-1 font-mono text-[11.5px] leading-5">
          {#each rows as r}
            {#if r.op === '…'}
              <div class="px-2 text-faint select-none">… {t(`${r.skipped} unveränderte Zeilen`, `${r.skipped} unchanged lines`)}</div>
            {:else}
              <div class="flex px-2 whitespace-pre {tone[r.op]}">
                <span class="w-4 shrink-0 select-none {mark[r.op]}">{r.op === ' ' ? '' : r.op}</span><span>{r.text || ' '}</span>
              </div>
            {/if}
          {/each}
        </div>
      </div>
    {/if}

    {#if files.length}
      <div>
        <div class="mb-1 font-medium text-muted">{t('Dateien', 'Files')}</div>
        <ul class="flex flex-col gap-0.5 font-mono text-[11.5px]">
          {#each files as f (f.op + f.path)}
            <li class="flex gap-2"><span class="w-4 text-center {mark[f.op as '+' | '-' | '~']}">{f.op}</span><span class="truncate">{f.path}</span>
              <span class="ml-auto font-sans text-faint">{f.op === '+' ? t('neu', 'added') : f.op === '-' ? t('entfernt', 'removed') : t('geändert', 'changed')}</span></li>
          {/each}
        </ul>
      </div>
    {/if}

    {#if !descriptionChanged && !rows.length && !files.length}
      <div class="text-faint">{t('Nur Metadaten haben sich geändert.', 'Only metadata changed.')}</div>
    {/if}
  </div>
</section>
