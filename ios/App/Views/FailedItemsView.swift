import SwiftUI

@MainActor
struct FailedItemsView: View {
    let session: SessionStore

    var body: some View {
        FilteredItemsView(failedItemsFor: session)
    }
}
