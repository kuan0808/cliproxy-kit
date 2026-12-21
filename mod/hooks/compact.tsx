import type { Elements, RenderElement } from 'claude-code'
import type { Act, Facts } from './view'

/** A single reading for both the working strip and a narrow idle band.
 * Keep controls in their own wrapping group so a long model never costs an action. */
export function compactBand(
  { Box, Text, Button }: Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>,
  f: Facts, desktop: boolean, expand?: Act,
): RenderElement {
  const actions = [f.controls.unroute, f.controls.switch, f.controls.quota, expand]
    .filter((a): a is Act => !!a?.run)
  return (
    <Box key="strip" columnGap={2} flexWrap="wrap" alignItems="center" paddingX={1}>
      {!f.empty ? <Text bold>{[f.acct || !f.proxied ? f.account : `${f.t('expected')} ${f.account}`, f.modelName].filter(Boolean).join(' · ')}</Text>
        : !f.top ? <Text>{f.account}</Text> : null}
      {f.compact ? <Text>{f.compact}</Text> : null}
      <Box columnGap={2} flexWrap="wrap">
        {actions.map(a => <Button key={a.key} label={desktop ? a.label.charAt(0).toUpperCase() + a.label.slice(1) : a.label} plain={desktop ? undefined : true} onPress={a.run!} />)}
      </Box>
    </Box>
  )
}
