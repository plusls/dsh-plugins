/** DSH LLM provider identity for Hub Sessions; models and metadata are session-scoped in Agent Hub. */

import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { HarnessAdapterInfo } from '../shared/contract.ts'

/**
 * Hub 的模型目录只能在 live HarnessSession 上查询，不能投影成 provider 级全局目录。
 * 这里只保留 provider 身份，模型选择由 Hub 面板和 Hub HTTP 接口完成。
 */
export class HubLlmAdapter extends LlmAdapter {
  constructor(
    private readonly provider: string,
    private readonly info: HarnessAdapterInfo,
  ) {
    super()
  }

  override providerInfo() {
    return { id: this.provider, name: this.info.displayName ?? this.provider }
  }

  override async listModels(): Promise<readonly LlmModelInfo[]> {
    return []
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (provider !== this.provider) throw new Error('unexpected provider ' + provider)
    return { provider, id: model, name: model }
  }

  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error(
      'Agent Hub models run inside their native harness and cannot serve direct DSH model calls',
    )
  }
}
