import { dirname } from 'node:path'
import process from 'node:process'

import { loadConfig } from '@unocss/config'
import type { BlocklistMeta, UnoGenerator } from '@unocss/core'
import { collapseVariantGroup, createGenerator, parseVariantGroup } from '@unocss/core'
import { runAsWorker } from 'synckit'

const MAX_RESULT_CACHE = 4096
const MAX_TOKEN_CACHE = 8192
const EMPTY_BLOCKLIST: [string, BlocklistMeta | undefined][] = []
const VIRTUAL_FILE_RE = /\.\w+\/[^/]+$/
const collator = new Intl.Collator()

interface GeneratorEntry {
  uno: UnoGenerator<any>
  variantGroupSeparators: string[] | undefined
  hasBlocklist: boolean
  hasPreprocess: boolean
  sortCache: Map<string, string>
  tokenOrderCache: Map<string, number | null>
  blocklistCache: Map<string, [string, BlocklistMeta | undefined][]>
  blockedTokenCache: Map<string, BlocklistMeta | null | undefined>
}

const promises = new Map<string, Promise<GeneratorEntry> | undefined>()
const resolvedEntries = new Map<string, GeneratorEntry>()

// 1-slot inline caches to avoid string allocations on hot paths
let lastConfigPath: string | undefined
let lastConfigEntry: GeneratorEntry | undefined
let lastId: string | undefined
let lastIdDir: string | undefined
let lastDirEntry: GeneratorEntry | undefined

// bypass icon rules in ESLint
process.env.ESLINT ||= 'true'

function getSearchCwd(id: string): string {
  if (id === lastId && lastIdDir !== undefined) {
    return lastIdDir
  }

  let dir: string
  if (VIRTUAL_FILE_RE.test(id)) {
    const realPath = id.slice(0, id.lastIndexOf('/'))
    dir = dirname(realPath)
  } else {
    dir = dirname(id)
  }

  lastId = id
  lastIdDir = dir
  lastDirEntry = undefined
  return dir
}

function getCacheKey(configPath?: string, id?: string): string {
  if (configPath) {
    return `config:${configPath}`
  }
  if (id) {
    return `dir:${getSearchCwd(id)}`
  }
  return `cwd:${process.cwd()}`
}

async function _createEntry(configPath?: string, id?: string): Promise<GeneratorEntry> {
  const searchFrom = configPath ? process.cwd() : id ? getSearchCwd(id) : process.cwd()

  const { config, sources } = await loadConfig(searchFrom, configPath)
  if (!sources.length) {
    throw new Error(
      '[@subf/unocss] No config file found, create a `uno.config.ts` file in your project root and try again.',
    )
  }
  const uno = await createGenerator({
    ...config,
    warn: false,
  })
  uno.config.details = true

  const variantGroup = uno.config.transformers?.find(
    (transformer) => transformer.name === '@unocss/transformer-variant-group',
  )
  let variantGroupSeparators: string[] | undefined
  if (variantGroup) {
    // The transformer captures separators in its closure and exposes them through codeFilter.
    const separators = [':', '-'].filter(
      (separator) => variantGroup.codeFilter?.(`${separator}(`, id || '') ?? true,
    )
    if (separators.length > 0) {
      variantGroupSeparators = separators
    }
  }

  return {
    uno,
    variantGroupSeparators,
    hasBlocklist: uno.config.blocklist.length > 0,
    hasPreprocess: uno.config.preprocess.length > 0,
    sortCache: new Map(),
    tokenOrderCache: new Map(),
    blocklistCache: new Map(),
    blockedTokenCache: new Map(),
  }
}

function getEntrySync(configPath?: string, id?: string): GeneratorEntry | undefined {
  if (configPath) {
    if (configPath === lastConfigPath && lastConfigEntry !== undefined) {
      return lastConfigEntry
    }
    const entry = resolvedEntries.get(`config:${configPath}`)
    if (entry) {
      lastConfigPath = configPath
      lastConfigEntry = entry
    }
    return entry
  }
  if (id) {
    if (id === lastId && lastDirEntry !== undefined) {
      return lastDirEntry
    }
    const dir = getSearchCwd(id)
    const entry = resolvedEntries.get(`dir:${dir}`)
    if (entry) {
      lastDirEntry = entry
    }
    return entry
  }
  return resolvedEntries.get(`cwd:${process.cwd()}`)
}

async function getEntry(configPath?: string, id?: string): Promise<GeneratorEntry> {
  const cached = getEntrySync(configPath, id)
  if (cached) {
    return cached
  }

  const cacheKey = getCacheKey(configPath, id)
  let promise = promises.get(cacheKey)
  if (!promise) {
    promise = _createEntry(configPath, id)
      .then((entry) => {
        resolvedEntries.set(cacheKey, entry)
        if (configPath) {
          lastConfigPath = configPath
          lastConfigEntry = entry
        } else if (id) {
          getSearchCwd(id)
          lastDirEntry = entry
        }
        return entry
      })
      .catch((error) => {
        if (promises.get(cacheKey) === promise) {
          promises.delete(cacheKey)
        }
        throw error
      })
    promises.set(cacheKey, promise)
  }
  return await promise
}

export async function getGenerator(configPath?: string, id?: string): Promise<UnoGenerator<any>> {
  return (await getEntry(configPath, id)).uno
}

function cacheSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  if (map.size >= limit) {
    map.clear()
  }
  map.set(key, value)
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11
}

/**
 * Split a string on ASCII whitespace without regex overhead, skipping empty segments.
 */
function splitWhitespace(input: string, out: string[]): void {
  const len = input.length
  let start = -1
  for (let i = 0; i < len; i++) {
    const code = input.codePointAt(i)!
    if (isWhitespaceCode(code) || (code > 127 && /\s/.test(input[i]!))) {
      if (start !== -1) {
        out.push(input.slice(start, i))
        start = -1
      }
    } else if (start === -1) {
      start = i
    }
  }
  if (start !== -1) {
    out.push(input.slice(start, len))
  }
}

function finalizeSort(
  entry: GeneratorEntry,
  originalRules: string,
  tokens: string[],
  expandedPrefixes: string[] | undefined,
): string {
  const { tokenOrderCache, sortCache } = entry
  const unknown: string[] = []
  const known: [number, string][] = []
  let isSorted = true
  let prevOrder = -Infinity
  let prevToken = ''

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    const order = tokenOrderCache.get(token)
    if (order === null || order === undefined) {
      unknown.push(token)
      continue
    }
    if (isSorted) {
      if (order < prevOrder || (order === prevOrder && collator.compare(prevToken, token) > 0)) {
        isSorted = false
      } else {
        prevOrder = order
        prevToken = token
      }
    }
    known.push([order, token])
  }

  if (!isSorted && known.length > 1) {
    known.sort((a, b) => {
      const diff = a[0] - b[0]
      return diff !== 0 ? diff : collator.compare(a[1], b[1])
    })
  }

  let sorted = ''
  for (let i = 0; i < known.length; i++) {
    sorted = i === 0 ? known[i]![1] : `${sorted} ${known[i]![1]}`
  }

  if (expandedPrefixes?.length) {
    sorted = collapseVariantGroup(sorted, expandedPrefixes)
  }

  let result: string
  if (unknown.length === 0) {
    result = sorted.trim()
  } else if (!sorted) {
    result = unknown.join(' ').trim()
  } else {
    result = `${unknown.join(' ')} ${sorted}`.trim()
  }

  cacheSet(sortCache, originalRules, result, MAX_RESULT_CACHE)
  return result
}

async function resolveMissingTokensAndSort(
  entry: GeneratorEntry,
  originalRules: string,
  tokens: string[],
  misses: Set<string>,
  expandedPrefixes: string[] | undefined,
): Promise<string> {
  const { uno, tokenOrderCache } = entry
  await Promise.all(
    [...misses].map(async (raw) => {
      const parsed = await uno.parseToken(raw)
      if (!parsed) {
        cacheSet(tokenOrderCache, raw, null, MAX_TOKEN_CACHE)
        return
      }
      const variantRank = (parsed[0]?.[5]?.variantHandlers?.length || 0) * 100_000
      const order = (parsed[0]?.[0] ?? 0) + variantRank
      cacheSet(tokenOrderCache, raw, order, MAX_TOKEN_CACHE)
    }),
  )
  return finalizeSort(entry, originalRules, tokens, expandedPrefixes)
}

/**
 * Sorts UnoCSS utility classes by their variant order and name.
 * Runs synchronously whenever the generator and all tokens are cached.
 */
function sortWithEntry(entry: GeneratorEntry, rules: string): string | Promise<string> {
  const cached = entry.sortCache.get(rules)
  if (cached !== undefined) {
    return cached
  }

  const trimmed = rules.trim()
  if (!trimmed) {
    cacheSet(entry.sortCache, rules, '', MAX_RESULT_CACHE)
    return ''
  }

  const hasParen = trimmed.includes('(')
  const tokens: string[] = []
  let expandedPrefixes: string[] | undefined

  if (!hasParen) {
    splitWhitespace(trimmed, tokens)
    if (tokens.length <= 1) {
      cacheSet(entry.sortCache, rules, trimmed, MAX_RESULT_CACHE)
      return trimmed
    }
  } else {
    let working = rules
    if (entry.variantGroupSeparators) {
      const expandedResult = parseVariantGroup(working, entry.variantGroupSeparators)
      working = expandedResult.expanded
      if (expandedResult.prefixes.length > 0) {
        expandedPrefixes = expandedResult.prefixes
      }
    }

    // Keep groups excluded by the transformer intact instead of sorting their inner tokens.
    const groups = [...parseVariantGroup(working).groupsByOffset].sort(([a], [b]) => a - b)
    if (groups.length === 0) {
      splitWhitespace(working, tokens)
    } else {
      let offset = 0
      for (const [start, group] of groups) {
        splitWhitespace(working.slice(offset, start), tokens)
        tokens.push(working.slice(start, start + group.length))
        offset = start + group.length
      }
      splitWhitespace(working.slice(offset), tokens)
    }
  }

  const { tokenOrderCache } = entry
  let misses: Set<string> | undefined
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (!tokenOrderCache.has(token)) {
      misses ??= new Set()
      misses.add(token)
    }
  }

  if (!misses) {
    return finalizeSort(entry, rules, tokens, expandedPrefixes)
  }

  return resolveMissingTokensAndSort(entry, rules, tokens, misses, expandedPrefixes)
}

function actionSort(
  configPath: string | undefined,
  rules: string,
  id?: string,
): string | Promise<string> {
  const entry = getEntrySync(configPath, id)
  if (entry) {
    return sortWithEntry(entry, rules)
  }
  return getEntry(configPath, id).then((resolved) => sortWithEntry(resolved, rules))
}

function getBlocklistMeta(raw: string, meta?: BlocklistMeta): BlocklistMeta | undefined {
  return meta?.message
    ? {
        ...meta,
        message: typeof meta.message === 'function' ? meta.message(raw) : meta.message,
      }
    : meta
}

async function resolveBlocklist(
  entry: GeneratorEntry,
  classes: string,
  id?: string,
): Promise<[string, BlocklistMeta | undefined][]> {
  const { uno, hasPreprocess, blockedTokenCache, blocklistCache } = entry
  const extracted = await uno.applyExtractors(classes, id)
  const blocked = new Map<string, BlocklistMeta | undefined>()
  const misses: string[] = []

  for (const raw of extracted) {
    const cached = blockedTokenCache.get(raw)
    if (cached !== undefined) {
      if (cached !== null) {
        blocked.set(raw, cached)
      }
      continue
    }
    if (blockedTokenCache.has(raw)) {
      // Cached as blocked with `undefined` metadata
      blocked.set(raw, undefined)
      continue
    }
    misses.push(raw)
  }

  if (misses.length > 0) {
    await Promise.all(
      misses.map(async (raw) => {
        const direct = uno.getBlocked(raw)
        if (direct) {
          const meta = getBlocklistMeta(raw, direct[1])
          cacheSet(blockedTokenCache, raw, meta, MAX_TOKEN_CACHE)
          blocked.set(raw, meta)
          return
        }
        let current = raw
        if (hasPreprocess) {
          for (const p of uno.config.preprocess) {
            current = p(raw)!
          }
        }
        const results = await uno.matchVariants(raw, current)
        let matched = false
        let matchedMeta: BlocklistMeta | undefined
        for (const r of results) {
          const rule = r && uno.getBlocked(r[1])
          if (rule) {
            matched = true
            matchedMeta = getBlocklistMeta(raw, rule[1])
            blocked.set(raw, matchedMeta)
          }
        }
        cacheSet(blockedTokenCache, raw, matched ? matchedMeta : null, MAX_TOKEN_CACHE)
      }),
    )
  }

  const result = blocked.size > 0 ? [...blocked] : EMPTY_BLOCKLIST
  cacheSet(blocklistCache, classes, result, MAX_RESULT_CACHE)
  return result
}

function blocklistWithEntry(
  entry: GeneratorEntry,
  classes: string,
  id?: string,
): [string, BlocklistMeta | undefined][] | Promise<[string, BlocklistMeta | undefined][]> {
  if (!entry.hasBlocklist) {
    return EMPTY_BLOCKLIST
  }
  const cached = entry.blocklistCache.get(classes)
  if (cached !== undefined) {
    return cached
  }
  return resolveBlocklist(entry, classes, id)
}

function actionBlocklist(
  configPath: string | undefined,
  classes: string,
  id?: string,
): [string, BlocklistMeta | undefined][] | Promise<[string, BlocklistMeta | undefined][]> {
  const entry = getEntrySync(configPath, id)
  if (entry) {
    return blocklistWithEntry(entry, classes, id)
  }
  return getEntry(configPath, id).then((resolved) => blocklistWithEntry(resolved, classes, id))
}

export function run(
  action: 'sort',
  configPath: string | undefined,
  classes: string,
  id?: string,
): string
export function run(
  action: 'blocklist',
  configPath: string | undefined,
  classes: string,
  id?: string,
): [string, BlocklistMeta | undefined][]
export function run(action: string, ...args: any[]): any {
  switch (action) {
    case 'sort':
      // @ts-expect-error cast
      return actionSort(...args)
    case 'blocklist':
      // @ts-expect-error cast
      return actionBlocklist(...args)
  }
}

runAsWorker(run)
