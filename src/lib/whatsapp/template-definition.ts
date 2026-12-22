import { extractVariableIndices, extractVariableTokens } from './template-validators'
import type { MessageTemplate } from '@/types'
import type { SendTimeParams } from './template-send-builder'

export interface MetaTemplateButtonComponent {
  type: string
  text?: string
  payload?: string
  url?: string
  phone_number?: string
  example?: string[] | string
}

export interface MetaTemplateComponent {
  type: string
  text?: string
  format?: string
  buttons?: MetaTemplateButtonComponent[]
  example?: unknown
}

export interface NormalizedTemplateDefinition {
  header: { type: string; required: boolean; text?: string } | null
  footer: string | null
  body_parameters: Array<{ key: string; position: number; required: true }>
  buttons: Array<{
    type: string
    text: string
    payload?: string
    url?: string
    phone_number?: string
    parameter_required: boolean
  }>
  required_media_type: 'image' | 'video' | 'document' | null
  dynamic_url_requirements: Array<{ button_index: number; position: number }>
  raw_components: MetaTemplateComponent[]
}

/** Build the stable, composer-friendly schema stored beside every Meta template. */
export function normalizeTemplateDefinition(
  components: MetaTemplateComponent[],
): NormalizedTemplateDefinition {
  const header = components.find((component) => component.type.toUpperCase() === 'HEADER')
  const body = components.find((component) => component.type.toUpperCase() === 'BODY')
  const footer = components.find((component) => component.type.toUpperCase() === 'FOOTER')
  const buttonComponent = components.find((component) => component.type.toUpperCase() === 'BUTTONS')

  const headerFormat = header?.format?.toLowerCase()
  const normalizedHeader = header && headerFormat
    ? {
        type: headerFormat,
        required: headerFormat !== 'text',
        ...(header.text !== undefined ? { text: header.text } : {}),
      }
    : null

  const bodyParameters = extractVariableTokens(body?.text ?? '').map((token) => ({
    key: token.name ?? String(token.index),
    position: token.index,
    required: true as const,
  }))

  const dynamicUrlRequirements: NormalizedTemplateDefinition['dynamic_url_requirements'] = []
  const buttons = (buttonComponent?.buttons ?? []).map((button, index) => {
    const type = button.type.toLowerCase()
    const indices = type === 'url' ? extractVariableIndices(button.url ?? '') : []
    for (const position of indices) {
      dynamicUrlRequirements.push({ button_index: index, position })
    }
    return {
      type,
      text: button.text ?? '',
      ...(button.payload !== undefined ? { payload: button.payload } : {}),
      ...(button.url !== undefined ? { url: button.url } : {}),
      ...(button.phone_number !== undefined ? { phone_number: button.phone_number } : {}),
      parameter_required: type === 'copy_code' || indices.length > 0,
    }
  })

  const mediaType = headerFormat === 'image' || headerFormat === 'video' || headerFormat === 'document'
    ? headerFormat
    : null

  return {
    header: normalizedHeader,
    footer: footer?.text ?? null,
    body_parameters: bodyParameters,
    buttons,
    required_media_type: mediaType,
    dynamic_url_requirements: dynamicUrlRequirements,
    raw_components: components,
  }
}


/** Validate broadcast inputs before any recipient is sent to Meta. */
export function validateTemplateSendReadiness(
  template: MessageTemplate,
  language: string,
  params: SendTimeParams,
): void {
  if (template.status !== 'APPROVED') {
    throw new Error(`Template ${template.name} must be APPROVED before broadcasting.`)
  }
  if (template.language !== language) {
    throw new Error(`Template ${template.name} has language ${template.language ?? 'unknown'}, not ${language}.`)
  }

  if (template.header_type && template.header_type !== 'text') {
    if (!params.headerMediaUrl?.trim() && !params.headerMediaId?.trim() && !template.header_media_url?.trim()) {
      throw new Error(`${template.header_type} header requires a media URL or media ID.`)
    }
  }

  const bodyTokens = extractVariableTokens(template.body_text)
  bodyTokens.forEach((token, index) => {
    if (!params.body?.[index]?.trim()) {
      throw new Error(`Template body parameter ${index + 1} is required.`)
    }
  })

  template.buttons?.forEach((button, index) => {
    const dynamic = button.type === 'URL' && extractVariableIndices(button.url).length > 0
    if (dynamic && !params.buttonParams?.[index]?.trim()) {
      throw new Error(`URL button ${index + 1} requires a dynamic URL parameter.`)
    }
  })
}
