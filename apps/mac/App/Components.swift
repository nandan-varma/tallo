import SwiftUI

/// A section title in the popover.
struct SectionHeader: View {
  let title: String
  var trailing: String?

  var body: some View {
    HStack {
      Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
      Spacer()
      if let trailing { Text(trailing).font(.caption).foregroundStyle(.tertiary).monospacedDigit() }
    }
    .accessibilityAddTraits(.isHeader)
  }
}
