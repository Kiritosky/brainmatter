<script lang="ts">
  import { t } from '#lib/i18n.ts';
  import { Check } from '@lucide/svelte';
  import type { SkillInfo, SkillVersion } from '#lib/api.ts';
  import { fileChanges, hunks, lineDiff } from '#lib/linediff.ts';

  /** What the skill is now, against the last version the user reviewed. */
  let { now, approved, onapprove }: { now: SkillInfo; approved: SkillVersion; onapprove: () => void } = $props();

  const rows = $derived(hunks(lineDiff(approved.body, now.body)));
  const descriptionChanged = $derived(now.description !== approved.description);
  const files = $derived(fileChanges(approved.files, now.files));
  const mark = { '+': 'text-[var(--diff-ok)]', '-': 'text-[var(--diff-danger)]', '~': 'text-warn', ' ': 'text-faint' } as const;
  const tone = { '+': 'bg-ok/10 text-[var(--diff-ok)]', '-': 'bg-danger/10 text-[var(--diff-danger)]', ' ': 'text-muted' } as const;
</script>

<section class="mb-5 overflow-hidden rounded-xl border border-ai/30 bg-ai/5" aria-label={t('Änderungen seit der geprüften Fassung', 'Changes since the reviewed version')}>
  <div class="flex items-center gap-2 border-b border-ai/20 px-3 py-2">
    <h3 class="min-w-0 flex-1 truncate text-xs font-semibold text-ai" title={t('Änderungen seit der geprüften Fassung', 'Changes since the reviewed version')}>{t('Änderungen seit der geprüften Fassung', 'Changes since the reviewed version')}</h3>
    <button class="btn-primary !h-7 shrink-0 !gap-1.5 !px-2.5 text-xs" onclick={onapprove}>
      <Check size={12} /> {t('Übernehmen', 'Approve')}
    </button>
  </div>

  <div class="flex flex-col gap-3 px-3 py-2.5 text-xs">
    {#if descriptionChanged}
      <div>
        <div class="mb-1 font-medium text-muted">{t('Beschreibung', 'Description')}</div>
        <div class="rounded-md bg-danger/10 px-2 py-1 text-[var(--diff-danger)]">{approved.description}</div>
        <div class="mt-0.5 rounded-md bg-ok/10 px-2 py-1 text-[var(--diff-ok)]">{now.description}</div>
      </div>
    {/if}

    {#if rows.length}
      <div>
        <div class="mb-1 font-medium text-muted">Text</div>
        <div class="rounded-md border border-line-soft bg-panel py-1 font-mono text-[11.5px] leading-5">
          {#each rows as r}
            {#if r.op === '…'}
              <div class="px-2 text-faint select-none">… {t(`${r.skipped} unveränderte Zeilen`, `${r.skipped} unchanged lines`)}</div>
            {:else}
              <div class="flex px-2 {tone[r.op]}">
                <span class="w-4 shrink-0 select-none {mark[r.op]}">{r.op === ' ' ? '' : r.op}</span><span class="min-w-0 [overflow-wrap:anywhere] whitespace-pre-wrap">{r.text || ' '}</span>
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
            <li class="flex gap-2"><span class="w-4 text-center {mark[f.op]}">{f.op}</span><span class="truncate">{f.path}</span>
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
