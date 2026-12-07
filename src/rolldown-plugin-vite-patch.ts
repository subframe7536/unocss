import MagicString from 'magic-string'
import { parseSync, Visitor } from 'vite'
import type { ESTree, Plugin } from 'vite'

const REQUIRED_PATCHES = [
  'Vite createFilter',
  'inspector import',
  'inspector registration',
  'default pipeline extensions',
  'vue-scoped mode',
  'shadow-dom mode',
  'content extractor signature',
  'filesystem watcher',
  'watcher state',
  'content server hook',
  'content extractor call',
  'native ignore filter',
] as const

type PatchName = (typeof REQUIRED_PATCHES)[number]

function isIdentifier(
  node: ESTree.Node | null | undefined,
  name: string,
): node is ESTree.IdentifierName {
  return node?.type === 'Identifier' && node.name === name
}

function isStringLiteral(
  node: ESTree.Node | null | undefined,
  value: string,
): node is ESTree.StringLiteral {
  return node?.type === 'Literal' && node.value === value
}

function getObjectProperty(
  obj: ESTree.ObjectExpression,
  name: string,
): ESTree.ObjectProperty | undefined {
  return obj.properties.find(
    (prop): prop is ESTree.ObjectProperty =>
      prop.type === 'Property' && !prop.computed && isIdentifier(prop.key, name),
  )
}

/**
 * Patch the published @unocss/vite@66.14.0 entry via AST while bundling it.
 * Required replacements fail loudly when upstream code changes.
 */
export const patchVitePlugin: Plugin = {
  name: 'patch-vite-plugin',
  transform: {
    filter: { id: /[/\\]@unocss[/\\]vite[/\\]dist[/\\]index\.mjs$/ },
    handler(code, id) {
      const { program, errors } = parseSync(id, code)
      if (errors.length > 0) {
        throw new Error(
          `[patch-vite-plugin] failed to parse ${id}: ${errors.map((e) => e.message).join('; ')}`,
        )
      }

      const s = new MagicString(code)
      const counts = new Map<PatchName, number>()
      const mark = (name: PatchName) => {
        counts.set(name, (counts.get(name) ?? 0) + 1)
      }

      let inSetupContentExtractor = false

      const visitor = new Visitor({
        ImportDeclaration(node) {
          if (
            node.source.value === 'unplugin-utils' &&
            node.specifiers.some(
              (spec) =>
                spec.type === 'ImportSpecifier' &&
                spec.imported.type === 'Identifier' &&
                spec.imported.name === 'createFilter',
            )
          ) {
            s.overwrite(node.source.start, node.source.end, '"vite"')
            mark('Vite createFilter')
          } else if (node.source.value === '@unocss/inspector') {
            s.remove(node.start, node.end)
            mark('inspector import')
          }
        },

        VariableDeclarator(node) {
          if (
            isIdentifier(node.id, 'defaultPipelineInclude') &&
            node.init?.type === 'ArrayExpression'
          ) {
            for (const el of node.init.elements) {
              if (
                el?.type === 'Literal' &&
                'regex' in el &&
                el.regex.pattern.includes('vue|svelte|')
              ) {
                s.overwrite(
                  el.start,
                  el.end,
                  code.slice(el.start, el.end).replace('vue|svelte|', ''),
                )
                mark('default pipeline extensions')
              }
            }
          }
        },

        VariableDeclaration(node) {
          if (node.declarations.length === 1) {
            const decl = node.declarations[0]
            if (decl && isIdentifier(decl.id, 'viteConfig') && !decl.init) {
              s.appendRight(node.end, '\nlet viteWatcher;')
              mark('watcher state')
            }
          }
        },

        FunctionDeclaration(node) {
          if (!isIdentifier(node.id, 'setupContentExtractor')) {
            return
          }
          inSetupContentExtractor = true
          const firstParam = node.params[0]
          const secondParam = node.params[1]
          if (node.params.length === 2 && firstParam && secondParam) {
            s.overwrite(firstParam.start, secondParam.end, 'ctx, shouldWatch, viteWatcher')
            mark('content extractor signature')
          }
        },

        'FunctionDeclaration:exit'(node) {
          if (isIdentifier(node.id, 'setupContentExtractor')) {
            inSetupContentExtractor = false
          }
        },

        IfStatement(node) {
          if (inSetupContentExtractor && isIdentifier(node.test, 'shouldWatch')) {
            s.overwrite(
              node.start,
              node.end,
              [
                'if (shouldWatch && viteWatcher) {',
                '\tconst absoluteFiles = files.map((file) => isAbsolute(file) ? file : resolve(root, file));',
                '\tconst watchedFiles = new Set(absoluteFiles);',
                '\tviteWatcher.add(absoluteFiles);',
                '\tconst onFileEvent = (file) => {',
                '\t\tif (watchedFiles.has(file)) tasks.push(extractFile(file));',
                '\t};',
                '\tviteWatcher.on("add", onFileEvent);',
                '\tviteWatcher.on("change", onFileEvent);',
                '}',
              ].join('\n'),
            )
            mark('filesystem watcher')
            return
          }

          if (
            node.test.type === 'BinaryExpression' &&
            node.test.operator === '!==' &&
            node.test.left.type === 'MemberExpression' &&
            !node.test.left.computed &&
            isIdentifier(node.test.left.object, 'inlineConfig') &&
            isIdentifier(node.test.left.property, 'inspector') &&
            node.test.right.type === 'Literal' &&
            node.test.right.value === false
          ) {
            s.remove(node.start, node.end)
            mark('inspector registration')
            return
          }

          if (
            node.test.type === 'BinaryExpression' &&
            node.test.operator === '===' &&
            isIdentifier(node.test.left, 'mode')
          ) {
            if (isStringLiteral(node.test.right, 'vue-scoped')) {
              s.overwrite(
                node.consequent.start,
                node.consequent.end,
                'throw new Error("[@subf/unocss] vue-scoped mode removed");',
              )
              mark('vue-scoped mode')
            } else if (isStringLiteral(node.test.right, 'shadow-dom')) {
              s.overwrite(
                node.consequent.start,
                node.consequent.end,
                'throw new Error("[@subf/unocss] shadow-dom mode removed");',
              )
              mark('shadow-dom mode')
            }
          }
        },

        CallExpression(node) {
          if (isIdentifier(node.callee, 'setupContentExtractor') && node.arguments.length === 2) {
            const lastArg = node.arguments[1]
            if (lastArg) {
              s.appendRight(lastArg.end, ', viteWatcher')
              mark('content extractor call')
            }
          }
        },

        ObjectExpression(node) {
          const nameProp = getObjectProperty(node, 'name')
          if (!nameProp) {
            return
          }

          if (isStringLiteral(nameProp.value, 'unocss:global:content')) {
            const configResolved = getObjectProperty(node, 'configResolved')
            if (configResolved) {
              s.appendRight(
                configResolved.end,
                ',\nconfigureServer(server) {\n\tviteWatcher = server.watcher;\n}',
              )
              mark('content server hook')
            }
            return
          }

          if (
            nameProp.value.type === 'TemplateLiteral' &&
            nameProp.value.quasis[0]?.value.raw === 'unocss:transformers:'
          ) {
            const transformProp = getObjectProperty(node, 'transform')
            if (transformProp) {
              s.overwrite(
                transformProp.start,
                transformProp.end,
                [
                  'transform: {',
                  '\tfilter: { code: { exclude: "@unocss-ignore" } },',
                  '\thandler(code, id) {',
                  '\t\treturn applyTransformers(ctx, code, id, order);',
                  '\t},',
                  '}',
                ].join('\n'),
              )
              mark('native ignore filter')
            }
          }
        },
      })

      visitor.visit(program)

      for (const name of REQUIRED_PATCHES) {
        const count = counts.get(name) ?? 0
        if (count !== 1) {
          throw new Error(
            `[patch-vite-plugin] ${name}: expected 1 matches, found ${count}. Regenerate the patch for the installed @unocss/vite version.`,
          )
        }
      }

      return {
        code: s.toString(),
        map: s.generateMap({ hires: true }),
      }
    },
  },
}
