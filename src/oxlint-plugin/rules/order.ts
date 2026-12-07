import type { ESTree, Range, Rule } from '@oxlint/plugins'

import {
  isPossibleLiteral,
  isSimpleTemplateLiteral,
  isStringRaw,
  sortClasses,
  CLASS_FIELDS,
  UNO_FUNCTIONS,
  UNO_VARIABLES,
} from './_.ts'

const rule: Rule = {
  meta: {
    type: 'layout',
    fixable: 'code',
    docs: {
      description: 'Order of UnoCSS utilities in class attribute',
      url: 'https://unocss.dev/integrations/eslint#rules',
    },
    messages: {
      'invalid-order': 'UnoCSS utilities are not ordered. Run with `--fix` to auto sort',
    },
    schema: [
      {
        type: 'object',
        properties: {
          unoFunctions: {
            type: 'array',
            items: { type: 'string' },
          },
          unoVariables: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        additionalProperties: false,
      },
    ],
    defaultOptions: [
      {
        unoFunctions: UNO_FUNCTIONS,
        unoVariables: UNO_VARIABLES,
      },
    ],
  },
  createOnce(context) {
    let lowerFunctions: Set<string>
    let unoVariablesRegexes: RegExp[]

    function isUnoFunction(name: string) {
      return lowerFunctions.has(name.toLowerCase())
    }

    function isUnoVariable(name: string) {
      return unoVariablesRegexes.some((reg) => reg.test(name))
    }

    function unwrapTsExpression(node: ESTree.Expression): ESTree.Expression {
      let current = node
      while (current.type === 'TSAsExpression' || current.type === 'TSSatisfiesExpression') {
        current = current.expression
      }
      return current
    }

    function checkLiteral(node: ESTree.StringLiteral) {
      if (typeof node.value !== 'string' || !node.value.trim()) {
        return
      }
      const input = node.value
      const sorted = sortClasses(context, input, context.filename).trim()

      if (sorted !== input) {
        context.report({
          node,
          loc: node.loc,
          messageId: 'invalid-order',
          fix(fixer) {
            return fixer.replaceTextRange([node.range[0] + 1, node.range[1] - 1], sorted)
          },
        })
      }
    }

    function checkTemplateElement(quasi: ESTree.TemplateElement) {
      const input = quasi.value.raw
      if (!input) {
        return
      }

      const getRange = (): Range | undefined => {
        const text = context.sourceCode.getText(quasi)
        const raw = quasi.value.raw
        if (!text.includes(raw)) {
          return
        }
        const rawStart = text.indexOf(raw)
        const start = quasi.range[0] + rawStart
        const end = quasi.range[0] + rawStart + raw.length
        if (start < quasi.range[0] || end > quasi.range[1]) {
          return
        }
        return [start, end]
      }
      const realRange = getRange()
      if (!realRange) {
        return
      }

      let sorted = sortClasses(context, input, context.filename).trim()
      if (/^\s/.test(input)) {
        sorted = ` ${sorted}`
      }
      if (/\s$/.test(input)) {
        sorted += ' '
      }

      if (sorted !== input) {
        context.report({
          node: quasi,
          loc: quasi.loc,
          messageId: 'invalid-order',
          fix(fixer) {
            const realRange = getRange()
            if (!realRange) {
              return null
            }
            return fixer.replaceTextRange(realRange, sorted)
          },
        })
      }
    }

    function checkPossibleLiteral(...nodes: ESTree.Node[]) {
      nodes.forEach((node) => {
        if (!isPossibleLiteral(node)) {
          return
        }

        if (node.type === 'Literal' && typeof node.value === 'string') {
          return checkLiteral(node)
        }

        if (node.type === 'TemplateLiteral' && isSimpleTemplateLiteral(node)) {
          return checkTemplateElement(node.quasis[0]!)
        }

        if (
          node.type === 'TaggedTemplateExpression' &&
          isStringRaw(node.tag) &&
          isSimpleTemplateLiteral(node.quasi)
        ) {
          return checkTemplateElement(node.quasi.quasis[0]!)
        }

        if (
          node.type === 'TemplateLiteral' &&
          node.expressions.length > 0 &&
          node.quasis.length > 0
        ) {
          return void node.quasis.forEach((quasi) => {
            checkTemplateElement(quasi)
          })
        }
      })
    }

    function checkFunctionReturn(fn: ESTree.ArrowFunctionExpression | ESTree.Function): void {
      if (!fn.body) {
        return
      }
      if (fn.body.type !== 'BlockStatement') {
        checkClassValue(fn.body)
        return
      }

      for (const statement of fn.body.body) {
        if (statement.type === 'ReturnStatement' && statement.argument) {
          checkClassValue(statement.argument)
        }
      }
    }

    function checkClassValue(node: ESTree.Node, checkObjectKeys = false): void {
      if (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression') {
        checkClassValue(node.expression, checkObjectKeys)
        return
      }

      if (isPossibleLiteral(node)) {
        checkPossibleLiteral(node)
        return
      }

      if (node.type === 'ObjectExpression') {
        handleObjectExpression(node, checkObjectKeys)
        return
      }

      if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') {
        checkFunctionReturn(node)
      }
    }

    function handleObjectExpression(node: ESTree.ObjectExpression, checkKeys = false): void {
      node.properties.forEach((p) => {
        if (p.type !== 'Property') {
          return
        }

        checkClassValue(p.value, checkKeys)
      })

      if (checkKeys) {
        const keys = node.properties.filter((p) => p.type === 'Property').map((p) => p.key)
        checkPossibleLiteral(...keys)
      }
    }

    function visitCallArguments(node: ESTree.CallExpression, checkObjectKeys = false) {
      node.arguments.forEach((arg) => {
        if (arg.type === 'SpreadElement') {
          return
        }

        if (isPossibleLiteral(arg)) {
          return checkPossibleLiteral(arg)
        }

        if (arg.type === 'ConditionalExpression') {
          return checkPossibleLiteral(arg.consequent, arg.alternate)
        }

        if (arg.type === 'LogicalExpression') {
          return checkPossibleLiteral(arg.left, arg.right)
        }

        if (arg.type === 'ObjectExpression') {
          return handleObjectExpression(arg, checkObjectKeys)
        }

        if (arg.type === 'ArrayExpression') {
          return arg.elements.forEach((element) => {
            if (element && isPossibleLiteral(element)) {
              return checkPossibleLiteral(element)
            }
          })
        }
      })
    }

    return {
      before() {
        const [opts = {}] = (context.options || []) as [
          { unoFunctions?: string[]; unoVariables?: string[] }?,
        ]
        const { unoFunctions = UNO_FUNCTIONS, unoVariables = UNO_VARIABLES } = opts

        lowerFunctions = new Set(unoFunctions.map((name: string) => name.toLowerCase()))
        unoVariablesRegexes = unoVariables.map((regex: string) => new RegExp(regex, 'i'))
      },
      JSXAttribute(node) {
        if (
          typeof node.name.name === 'string' &&
          CLASS_FIELDS.includes(node.name.name.toLowerCase()) &&
          node.value
        ) {
          if (isPossibleLiteral(node.value)) {
            return checkPossibleLiteral(node.value)
          } else if (
            node.value.type === 'JSXExpressionContainer' &&
            isPossibleLiteral(node.value.expression)
          ) {
            return checkPossibleLiteral(node.value.expression)
          }
        }
      },

      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || !isUnoFunction(node.callee.name)) {
          return
        }

        visitCallArguments(node, true)
      },

      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier' || !node.init || !isUnoVariable(node.id.name)) {
          return
        }

        const init = unwrapTsExpression(node.init)

        if (
          isPossibleLiteral(init) ||
          init.type === 'ObjectExpression' ||
          init.type === 'ArrowFunctionExpression' ||
          init.type === 'FunctionExpression'
        ) {
          return checkClassValue(init)
        }

        if (init.type === 'CallExpression') {
          if (init.callee.type === 'Identifier' && isUnoFunction(init.callee.name)) {
            return
          }
          return visitCallArguments(init)
        }
      },
    }
  },
}

export default rule
