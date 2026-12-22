import type { Elements, RenderElement } from 'claude-code'

import { linesOf } from './copy'
import type { Act, Facts } from './view'

/** A single reading for both the working strip and a narrow idle band.
 * Keep controls in their own wrapping group so a long model never costs an action. What does not
 * fit on one line stacks, broken only between its parts: Chinese would wrap inside a word. */
export function compactBand(
  { Box, Text, Button }: Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>,
  f: Facts, columns: number, desktop: boolean, expand?: Act,
): RenderElement {
  const actions = [f.controls.unroute, f.controls.switch, f.controls.quota, expand]
    .filter((a): a is Act => !!a?.run)
  const lines = (parts: string[]) => linesOf(parts.filter(Boolean), columns - 2)
  const who = !f.empty || f.acct || !f.top ? lines([...f.account.split(' · '), f.modelName]) : []
  const reading = lines(f.compact.split(' · '))
  const stacked = who.length > 1 || reading.length > 1
  return (
    <Box key="strip" flexDirection={stacked ? 'column' : 'row'} columnGap={2} flexWrap={stacked ? 'nowrap' : 'wrap'} alignItems={stacked ? 'flex-start' : 'center'} paddingX={1}>
      {who.map((line, n) => <Text key={`who-${n}`} bold>{line}</Text>)}
      {reading.map((line, n) => <Text key={`reading-${n}`}>{line}</Text>)}
      <Box columnGap={2} flexWrap="wrap">
        {actions.map(a => <Button key={a.key} label={desktop ? a.label.charAt(0).toUpperCase() + a.label.slice(1) : a.label} plain={desktop ? undefined : true} onPress={a.run!} />)}
      </Box>
    </Box>
  )
}
