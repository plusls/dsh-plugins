/** adapter 交互请求/响应 schema。 */

import { z } from 'zod'
import { jsonValueSchema, nonEmptyStringSchema } from './common.ts'

const optionSchema = z.strictObject({
  label: nonEmptyStringSchema,
  description: z.string().optional(),
})

const questionSchema = z.strictObject({
  id: nonEmptyStringSchema,
  question: nonEmptyStringSchema,
  detail: z.string().optional(),
  header: z.string().optional(),
  options: z.array(optionSchema).optional(),
  multiSelect: z.boolean().optional(),
})

const fieldSchema = z.strictObject({
  name: nonEmptyStringSchema,
  label: nonEmptyStringSchema,
  description: z.string().optional(),
  required: z.boolean().optional(),
  options: z.array(optionSchema).optional(),
  multiple: z.boolean().optional(),
})

const actionSchema = z.strictObject({
  id: nonEmptyStringSchema,
  label: nonEmptyStringSchema,
  behavior: z.enum(['allow', 'deny']),
  variant: z.enum(['primary', 'secondary', 'danger']).optional(),
  input: jsonValueSchema.optional(),
})

const permissionRequestSchema = z
  .strictObject({
    kind: z.literal('permission'),
    title: nonEmptyStringSchema,
    description: z.string().optional(),
    input: jsonValueSchema.optional(),
    actions: z.array(actionSchema).min(1),
  })
  .superRefine((request, context) => {
    const ids = new Set<string>()
    const labels = new Set<string>()
    for (const [index, action] of request.actions.entries()) {
      if (ids.has(action.id))
        context.addIssue({
          code: 'custom',
          path: ['actions', index, 'id'],
          message: 'permission action ids must be unique',
        })
      ids.add(action.id)
      if (labels.has(action.label))
        context.addIssue({
          code: 'custom',
          path: ['actions', index, 'label'],
          message: 'permission action labels must be unique',
        })
      labels.add(action.label)
    }
    if (!request.actions.some((action) => action.behavior === 'allow')) {
      context.addIssue({
        code: 'custom',
        path: ['actions'],
        message: 'permission request needs at least one allow action',
      })
    }
  })

export const interactionRequestSchema = z.union([
  z
    .strictObject({
      kind: z.literal('questions'),
      questions: z.array(questionSchema).min(1),
    })
    .superRefine((request, context) => {
      const ids = new Set<string>()
      for (const [index, question] of request.questions.entries()) {
        if (ids.has(question.id))
          context.addIssue({
            code: 'custom',
            path: ['questions', index, 'id'],
            message: 'question ids must be unique',
          })
        ids.add(question.id)
      }
    }),
  z.strictObject({ kind: z.literal('plan'), plan: nonEmptyStringSchema }),
  z
    .strictObject({
      kind: z.literal('form'),
      title: nonEmptyStringSchema,
      fields: z.array(fieldSchema).min(1),
    })
    .superRefine((request, context) => {
      const names = new Set<string>()
      for (const [index, field] of request.fields.entries()) {
        if (names.has(field.name))
          context.addIssue({
            code: 'custom',
            path: ['fields', index, 'name'],
            message: 'form field names must be unique',
          })
        names.add(field.name)
      }
    }),
  permissionRequestSchema,
])
export type HarnessInteractionRequest = z.infer<typeof interactionRequestSchema>

const questionAnswerSchema = z.strictObject({
  id: nonEmptyStringSchema,
  selected: z.array(z.string()),
  custom: z.string().optional(),
})
export type HarnessQuestionAnswer = z.infer<typeof questionAnswerSchema>

export const permissionResponseSchema = z.discriminatedUnion('decision', [
  z.strictObject({
    kind: z.literal('permission'),
    decision: z.literal('allowed-once'),
    actionId: nonEmptyStringSchema,
    /** updatedInput 为 null 表示按原参数放行、未修改输入。 */
    updatedInput: jsonValueSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('permission'),
    decision: z.literal('rejected'),
    /** actionId 为 null 表示用户直接拒绝而未选择具体拒绝动作项。 */
    actionId: nonEmptyStringSchema.nullable(),
    /** reason 为 null 表示用户未填写拒绝原因。 */
    reason: nonEmptyStringSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('permission'),
    decision: z.literal('cancelled'),
  }),
  z.strictObject({
    kind: z.literal('permission'),
    decision: z.literal('unavailable'),
  }),
])

export const interactionResponseSchema = z.union([
  z.strictObject({
    kind: z.literal('questions'),
    answers: z.array(questionAnswerSchema),
  }),
  z.discriminatedUnion('approved', [
    z.strictObject({
      kind: z.literal('plan'),
      approved: z.literal(true),
    }),
    z.strictObject({
      kind: z.literal('plan'),
      approved: z.literal(false),
      /** feedback 为 null 表示驳回时未附修改意见。 */
      feedback: nonEmptyStringSchema.nullable(),
    }),
  ]),
  z.strictObject({
    kind: z.literal('form'),
    values: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  }),
  permissionResponseSchema,
])
export type HarnessInteractionResponse = z.infer<typeof interactionResponseSchema>
export type HarnessQuestion = z.infer<typeof questionSchema>
export type HarnessQuestionOption = z.infer<typeof optionSchema>
export type HarnessFormField = z.infer<typeof fieldSchema>
export type HarnessPermissionAction = z.infer<typeof actionSchema>
export type HarnessPermissionRequest = z.infer<typeof permissionRequestSchema>
export type HarnessPermissionResponse = z.infer<typeof permissionResponseSchema>
