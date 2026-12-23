import SettingsForm from './SettingsForm'

export default function NotConnected() {
  return (
    // padding-top is in .not-connected (src/index.css), which takes less of it with a phone's keyboard open.
    <div className="not-connected" style={{ display: 'flex', justifyContent: 'center' }}>
      <div style={{ width: '100%', maxWidth: 420 }}>
        <SettingsForm />
      </div>
    </div>
  )
}
