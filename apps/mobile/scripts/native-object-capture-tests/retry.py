"""Execute the production SwiftUI retry methods against controlled capture/upload seams."""
import argparse
from pathlib import Path
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
MOBILE = HERE.parents[1]
parser = argparse.ArgumentParser()
parser.add_argument('--evidence', type=Path, required=True)
args = parser.parse_args()
args.evidence.mkdir(parents=True, exist_ok=True)
APP = MOBILE / 'ios/ScanToMake'


def methods(file, header, names):
    source = (APP / file).read_text()
    section = source.split(header, 1)[1].split('\nstruct ', 1)[0]
    result = []
    for name in names:
        marker = next((m for m in ('    private func ' + name + '(', '    func ' + name + '(', '    static func ' + name + '(') if m in section), None)
        if marker is None:
            raise ValueError(f'Missing production retry method: {header} {name}')
        start = section.index(marker)
        end = section.index('{', start) + 1
        depth = 1
        while depth:
            depth += (section[end] == '{') - (section[end] == '}')
            end += 1
        result.append(section[start:end].replace('private func ', 'func ', 1))
    return '\n'.join(result)


# A capture can upload before Send. The project page can finish an interrupted send.
# MacConnection.sendProject is the one send path both use.
fixture = (HERE / 'RetryTests.swift').read_text().replace(
    '// NEW_OBJECT_METHODS', methods('Screens/NewProjectView.swift', 'struct NewObjectView: View {', ['make', 'scan', 'savedCapture', 'beginUpload', 'useJobDefault', 'declareStoppedScan']))
fixture = fixture.replace('// PROJECT_METHODS', methods(
    'Screens/ProjectView.swift', 'struct ProjectView: View {', ['resumeSavedCapture', 'finishSending', 'scan']))
fixture = fixture.replace('// SEND_PROJECT', methods(
    'Platform/MacConnection.swift', '@MainActor final class MacConnection {', ['sendProject', 'uploadProject', 'sendStoppedCapture', 'sendStoppedCaptureWithCount', 'justStopped', 'isEnough', 'resumesSend', 'ensureStillSending']))
fixture = fixture.replace('// DRAFT_SEND_METHODS', methods(
    'App/ProjectsStore.swift', '@MainActor @Observable final class ProjectsStore {', ['requestIsCurrent', 'prepareDraftSend', 'beginUpload', 'sendAfterUpload', 'sendFromProject']))
for name, file in [('KeptScan', 'Platform/MacConnection.swift'), ('ScanUse', 'Screens/NewProjectView.swift')]:
    declaration = next(line for line in (APP / file).read_text().splitlines() if line.startswith(f'    enum {name}:'))
    fixture = fixture.replace(f'    // {name}', declaration)
fixture = fixture.replace('// PROJECT_READS', (MOBILE.parents[1] / 'packages/CounterpartKit/Sources/CounterpartKit/Store/ProjectReads.swift').read_text().replace('public ', ''))
fixture_path = args.evidence / 'RetryFixture.swift'
fixture_path.write_text(fixture)
with tempfile.TemporaryDirectory(prefix='native-capture-retry-') as directory:
    binary = str(Path(directory) / 'retry')
    with (args.evidence / 'compile.log').open('w') as log:
        subprocess.run(['xcrun', 'swiftc', '-parse-as-library', str(fixture_path), '-o', binary],
                       stdout=log, stderr=subprocess.STDOUT, check=True, timeout=120)
    with (args.evidence / 'results.log').open('w') as log:
        subprocess.run([binary], stdout=log, stderr=subprocess.STDOUT, check=True, timeout=30)

# Exercise actual scan-result and draft selection methods. Only the native presentation and the
# Documents directory are replaced; model-file existence still uses a real temporary filesystem.
selection = (HERE / 'CaptureSelectionTests.swift').read_text().replace('// CAPTURE_METHODS', methods(
    'Platform/MacConnection.swift', '@MainActor final class MacConnection {', ['scan', 'finishedScan', 'localScan', 'localScanWarning'])
    .replace('URL.documentsDirectory', 'CaptureFixture.root'))
selection_path = args.evidence / 'CaptureSelectionFixture.swift'
selection_path.write_text(selection)
with tempfile.TemporaryDirectory(prefix='native-capture-selection-') as directory:
    binary = str(Path(directory) / 'selection')
    with (args.evidence / 'selection-compile.log').open('w') as log:
        subprocess.run(['xcrun', 'swiftc', '-parse-as-library', str(selection_path), '-o', binary],
                       stdout=log, stderr=subprocess.STDOUT, check=True, timeout=120)
    with (args.evidence / 'selection-results.log').open('w') as log:
        subprocess.run([binary], stdout=log, stderr=subprocess.STDOUT, check=True, timeout=30)
